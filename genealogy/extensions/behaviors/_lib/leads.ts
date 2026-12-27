import { z } from "npm:zod@4";
import { all, type JsonRecord, one, type StoredRecord } from "./runtime.ts";

export const Likely = z.enum(["high", "medium", "low"]);
/** Days before public trees are worth another look. */
export const RECHECK_DAYS = 90;
export const Rank = z.enum(["hot", "warm", "needs_owner", "cold"]);
export type Rank = z.infer<typeof Rank>;

export type Work = {
  question: string;
  status: string;
  note: string;
  about: string[];
  /** Somebody is on it now. */
  investigating: boolean;
  /** Open leads worth following, best first. */
  leads: string[];
  high: number;
  /** Records we can get online now. */
  online: string[];
  /** Records only a person can get. */
  owner: string[];
};

/** What is left to do on one question. Null if it was never opened. */
export function workLeft(
  question: string,
  data: StoredRecord[],
  at: string,
): Work | null {
  const q = one(data, "question");
  if (!q) return null;
  const promise = (l: JsonRecord) =>
    Likely.options.indexOf(Likely.parse(l.promise ?? "medium"));
  const leads = all(data, "lead").filter((l) => !l.outcome && promise(l) < 2)
    .sort((a, b) => promise(a) - promise(b));
  const wanted = all(data, "toGet").filter((t) => !t.outcome);
  const forOwner = (t: JsonRecord) =>
    t.access === "order" || t.access === "in_person";
  const investigation = one(data, "investigation");
  return {
    question,
    status: String(q.status),
    note: String(q.note ?? ""),
    about: (q.about ?? []) as string[],
    investigating: investigation !== null && !investigation.stopped,
    leads: leads.map((l) => String(l.what)),
    high: leads.filter((l) => promise(l) === 0).length,
    online: wanted.filter((t) =>
      !forOwner(t) && String(t.retryAfter ?? "") <= at
    ).map((t) => String(t.what)),
    owner: wanted.filter(forOwner).map((t) => String(t.what)),
  };
}

/** What still has to happen before a question may be called cold. */
export function notColdYet(
  { work, trees, searched, skipped, sites }: {
    work: Work;
    /** People it is about whose public trees nobody has checked lately. */
    trees: string[];
    searched: Set<string>;
    skipped: string[];
    sites: string[];
  },
): string[] {
  const left = sites.filter((s) => !searched.has(s) && !skipped.includes(s));
  return [
    ...work.leads.map((l) => `Follow or close this lead: ${l}`),
    ...work.online.map((r) => `Get this record, or say why not: ${r}`),
    ...work.owner.map((r) =>
      `The owner can still get this, so release it with blockedBy instead: ${r}`
    ),
    ...trees.map((p) =>
      `Check public trees for ${p}, with person log_tree_check.`
    ),
    ...left.map((s) =>
      `Search ${s} with this question's name, or give it in skipped with the reason.`
    ),
  ];
}

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;
/** Records from this close usually name someone's parents. */
const RECENT = 6;

export type LeafRank = { rank: Rank; why: string };

/** How worthwhile it is to look for someone's parents next, and why. */
export function rankLeaf(
  { work, generation, treeCheckDue }: {
    work: Work[];
    generation: number;
    treeCheckDue: boolean;
  },
): LeafRank {
  const sum = (of: (w: Work) => number) => work.reduce((n, w) => n + of(w), 0);
  const [leads, high, online, owner] = [
    sum((w) => w.leads.length),
    sum((w) => w.high),
    sum((w) => w.online.length),
    sum((w) => w.owner.length),
  ];
  // Ahead of "cold", so that a new lead brings a question back by itself.
  if (leads + online > 0) {
    const what = [
      ...leads
        ? [
          plural(leads, "open lead", "open leads") +
          (high ? `, ${high} of high promise` : ""),
        ]
        : [],
      ...online ? [plural(online, "record", "records") + " to get online"] : [],
    ];
    return { rank: "hot", why: what.join(", and ") };
  }
  const blocked = work.find((w) => w.status === "blocked");
  if (owner > 0 || blocked) {
    return {
      rank: "needs_owner",
      why: owner > 0
        ? `${plural(owner, "record", "records")} only the owner can get`
        : blocked!.note,
    };
  }
  if (work.length === 0) {
    return generation <= RECENT
      ? { rank: "hot", why: "Recent, and no question has been opened" }
      : { rank: "warm", why: "No question has been opened" };
  }
  if (treeCheckDue) {
    return { rank: "warm", why: "Public trees are due a look" };
  }
  const cold = work.find((w) => w.status === "cold");
  if (cold && work.every((w) => ["cold", "answered"].includes(w.status))) {
    return { rank: "cold", why: cold.note };
  }
  return { rank: "warm", why: "Its question has no good leads yet" };
}
