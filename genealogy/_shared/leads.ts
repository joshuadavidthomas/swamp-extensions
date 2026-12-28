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
  const questionRecord = one(data, "question");
  if (!questionRecord) return null;
  const promiseOf = (lead: JsonRecord) =>
    Likely.parse(lead.promise ?? "medium");
  const promiseRank = (lead: JsonRecord) =>
    Likely.options.indexOf(promiseOf(lead));
  const leads = all(data, "lead")
    .filter((lead) => !lead.outcome && promiseOf(lead) !== "low")
    .sort((a, b) => promiseRank(a) - promiseRank(b));
  const wanted = all(data, "toGet").filter((item) => !item.outcome);
  const forOwner = (item: JsonRecord) =>
    item.access === "order" || item.access === "in_person";
  const investigation = one(data, "investigation");
  return {
    question,
    status: String(questionRecord.status),
    note: String(questionRecord.note ?? ""),
    about: (questionRecord.about ?? []) as string[],
    investigating: investigation !== null && !investigation.stopped,
    leads: leads.map((lead) => String(lead.what)),
    high: leads.filter((lead) => promiseOf(lead) === "high").length,
    online: wanted.filter((item) =>
      !forOwner(item) && String(item.retryAfter ?? "") <= at
    ).map((item) => String(item.what)),
    owner: wanted.filter(forOwner).map((item) => String(item.what)),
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
  const leads = sum((w) => w.leads.length);
  const high = sum((w) => w.high);
  const online = sum((w) => w.online.length);
  const owner = sum((w) => w.owner.length);
  // Ahead of "cold", so that a new lead brings a question back by itself.
  if (leads + online > 0) {
    const what: string[] = [];
    if (leads > 0) {
      what.push(
        plural(leads, "open lead", "open leads") +
          (high ? `, ${high} of high promise` : ""),
      );
    }
    if (online > 0) {
      what.push(plural(online, "record", "records") + " to get online");
    }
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
