import { z } from "npm:zod@4";
import type { Context, StoredRecord } from "./runtime.ts";
import { one } from "./runtime.ts";
import {
  type Claim,
  Confidence,
  Decision,
  peopleIn,
  problemsWith,
  readClaim,
  type RuledOut,
  type Statement,
  type Status,
  statusOf,
} from "./claim_rules.ts";
import { latestYearOf } from "./domain/dates.ts";
import {
  type DecodedRecord,
  decodeRecord,
  type Standing,
} from "./record_rules.ts";
import { type DecodedPerson, decodeStoredPerson } from "./storage.ts";
import { tally, votesOn } from "./trial.ts";
import { makerOf } from "./reader_backends.ts";

export type ByOwner = Map<string, StoredRecord[]>;
export type JudgedClaim = Claim & {
  status: Status;
  why: string[];
  decision: Decision | null;
};

/** Everything on file, decoded at the Swamp boundary with every claim judged. */
export type File = {
  people: Map<string, DecodedPerson>;
  recordFiles: Map<string, DecodedRecord>;
  recordData: ByOwner;
  records: Map<string, Standing | null>;
  claims: JudgedClaim[];
  ruledOut: RuledOut;
};

export function buildFile(
  rawPeople: ByOwner,
  recordData: ByOwner,
  claimData: ByOwner,
  decisions: Decision[],
): File {
  const people = new Map(
    [...rawPeople].map(([name, data]) => [name, decodeStoredPerson(data)]),
  );
  const recordFiles = new Map(
    [...recordData].map(([name, data]) => [name, decodeRecord(data)]),
  );
  const records = new Map(
    [...recordFiles].map(([name, rec]) => [name, rec.standing]),
  );
  const byOwner = new Map(decisions.map((d) => [d.claim, d]));
  const claims = [...claimData].flatMap(([name, data]) => {
    const claim = readClaim(name, data);
    return claim
      ? [{ ...claim, decision: latest(byOwner.get(name), data) }]
      : [];
  });
  return {
    people,
    recordFiles,
    recordData,
    records,
    ...judgeAll(claims, records),
  };
}

/** The owner's word stands over the panel's, unless it was given earlier. */
function latest(owner: Decision | undefined, data: StoredRecord[]) {
  const stored = one(data, "admission");
  const panel = stored ? Decision.parse(stored) : null;
  if (!owner || !panel) return owner ?? panel;
  return owner.decision === "sent_back" || owner.firsthand ||
      owner.at >= panel.at
    ? owner
    : panel;
}

type Decided = Claim & { decision: Decision | null };

function judgeAll(claims: Decided[], records: File["records"]) {
  const judge = (claim: Decided, ruledOut?: RuledOut): JudgedClaim => ({
    ...claim,
    ...statusOf(claim, records, claim.decision, ruledOut),
  });
  const signed = (kind: Statement["kind"], ruledOut?: RuledOut) =>
    claims.filter((c) => c.statement.kind === kind)
      .map((c) => judge(c, ruledOut)).filter((c) => c.status === "signed_off");
  // Rulings first: they decide whether other claims may lean on a name.
  const rulings = signed("is_not").flatMap((c) =>
    c.statement.kind === "is_not" ? [c.statement] : []
  );
  const pair = (name: string, person: string) => `${name}|${person}`;
  const asWritten = new Set(rulings.map((s) => pair(s.subject, s.object)));
  // A ruling about someone covers every ID they are known by.
  const root = identities(signed("same_person", asWritten));
  const ids = new Set(claims.flatMap((c) => peopleIn(c.statement)));
  const ruledOut: RuledOut = new Set(
    rulings.flatMap((s) =>
      [...ids].filter((id) => root(id) === root(s.object))
        .map((id) => pair(s.subject, id))
    ),
  );
  return { claims: claims.map((c) => judge(c, ruledOut)), ruledOut };
}

/** The same file with one claim replaced. */
export function withClaim(file: File, claim: Decided): File {
  const claims = file.claims.map((c) => c.name === claim.name ? claim : c);
  return { ...file, ...judgeAll(claims, file.records) };
}

/** The same file as it would stand if these decisions were made too. */
export function withDecisions(file: File, decisions: Decision[]): File {
  const made = new Map(decisions.map((d) => [d.claim, d]));
  const claims = file.claims.map((c) => ({
    ...c,
    decision: made.get(c.name) ?? c.decision,
  }));
  return { ...file, ...judgeAll(claims, file.records) };
}

export async function loadFile<G>(context: Context<G>): Promise<File> {
  const load = async (type: string) => {
    const owners: ByOwner = new Map();
    const data = await context.queryData(
      `modelType == "@josh/genealogy/${type}" && dataType == "resource"`,
    );
    for (const item of data) {
      const list = owners.get(item.modelName);
      if (list) list.push(item);
      else owners.set(item.modelName, [item]);
    }
    return owners;
  };
  const [people, records, claims, signOff] = await Promise.all(
    ["person", "record", "claim", "sign-off"].map(load),
  );
  return buildFile(
    people,
    records,
    claims,
    [...signOff.values()].flat().filter((d) => d.specName === "decision")
      .map((d) => Decision.parse(d.attributes)),
  );
}

export const nameOf = ({ people }: File, person: string) =>
  people.get(person)?.profile?.name || person;

export function describe(file: File, s: Statement): string {
  const formatId = (id: string) => {
    const [record, mention] = id.split("#");
    if (!mention) return nameOf(file, id);
    const name = file.recordFiles.get(record)?.names.find((n) => n.id === id)
      ?.name;
    return `${name || id} (${id})`;
  };
  const subject = formatId(s.subject);
  switch (s.kind) {
    case "father":
    case "mother":
      return `${formatId(s.object)} is the ${s.kind} of ${subject}`;
    case "spouse":
      return `${formatId(s.object)} married ${subject}`;
    case "is":
      return `${subject} is ${formatId(s.object)}`;
    case "is_not":
      return `${subject} is not ${formatId(s.object)}`;
    case "same_person":
      return `${subject} and ${formatId(s.object)} are the same person`;
    case "fact":
      return `${subject}: ${s.fact}`;
  }
}

/** How long after a death somebody living may still have known them. */
const LIVING_MEMORY = 80;

/** Whether anyone living could know this for themselves, not from being told. */
export function canKnowFirsthand(
  file: File,
  claim: Claim,
  at: string,
): boolean {
  const stated = claim.evidence.some((e) =>
    e.effect === "supports" && e.direct && e.informed &&
    file.records.get(e.record)?.form === "family_testimony"
  );
  const oldest = Number(at.slice(0, 4)) - LIVING_MEMORY;
  return stated || peopleIn(claim.statement).every((person) => {
    const profile = file.people.get(person)?.profile;
    if (profile?.status === "living") return true;
    return (profile?.events ?? []).some((e) => {
      if (e.type !== "death" && e.type !== "burial") return false;
      const year = e.date ? latestYearOf(e.date) : undefined;
      return year !== undefined && year >= oldest;
    });
  });
}

/** Follow signed same_person claims, so one person has one ID. */
export function identities(claims: JudgedClaim[]): (id: string) => string {
  const next = new Map<string, string>();
  const root = (id: string): string => {
    const to = next.get(id);
    return to === undefined ? id : root(to);
  };
  for (const { statement: s, status } of claims) {
    if (s.kind !== "same_person" || status !== "signed_off") continue;
    const from = root(s.subject);
    const to = root(s.object);
    if (from !== to) next.set(from, to);
  }
  return root;
}

export const Review = z.object({
  toReview: z.array(z.object({
    claim: z.string(),
    says: z.string(),
    confidence: Confidence,
    why: z.array(z.string()).describe("Why it came back, if it did"),
    votes: z.string().default("").describe("How a panel of judges voted"),
    dissent: z.array(z.string()).default([]),
  })),
  byPanel: z.array(z.object({ claim: z.string(), says: z.string() }))
    .default([]).describe(
      "In the tree because the judges all found it proven. The owner hasn't signed it",
    ),
  onTrial: z.array(z.object({
    claim: z.string(),
    says: z.string(),
    judged: z.array(z.string()).describe("Companies whose model has voted"),
  })).default([]).describe("Claims that need another judge"),
  needsWork: z.array(z.object({
    claim: z.string(),
    says: z.string(),
    status: z.string(),
    why: z.array(z.string()),
  })),
});

/** What waits for a sign-off, and what isn't ready for one. */
export function reviewLists(file: File): z.infer<typeof Review> {
  const lists: z.infer<typeof Review> = {
    toReview: [],
    byPanel: [],
    onTrial: [],
    needsWork: [],
  };
  for (const claim of file.claims) {
    const { name, status, why } = claim;
    if (status === "set_aside") continue;
    const says = describe(file, claim.statement);
    const votes = votesOn(claim, file.records);
    const settled = status === "signed_off" && claim.decision?.firsthand;
    if (votes.length > 0 && !tally(votes) && !settled) {
      const judged = votes.map((v) => makerOf(v.model));
      lists.onTrial.push({ claim: name, says, judged });
    }
    if (status === "signed_off") {
      if (claim.decision?.from === "panel") {
        lists.byPanel.push({ claim: name, says });
      }
      continue;
    }
    const waiting = status === "ready" ||
      (status === "changed" &&
        problemsWith(claim, file.records, file.ruledOut).length === 0);
    if (waiting) {
      const confidence = claim.case?.confidence ?? "probable";
      const ruling = claim.case && claim.ruling?.at === claim.case.at
        ? claim.ruling
        : null;
      lists.toReview.push({
        claim: name,
        says,
        confidence,
        why: ruling?.note ? [...why, ruling.note] : why,
        votes: ruling?.votes ?? "",
        dissent: ruling?.dissent ?? [],
      });
    } else lists.needsWork.push({ claim: name, says, status, why });
  }
  return lists;
}

/** Signed claims that can't all be true. */
export function contradictions(file: File): string[] {
  const root = identities(file.claims);
  const signed = file.claims
    .filter((c) => c.status === "signed_off")
    .flatMap((claim) => {
      if (claim.statement.kind === "fact") return [];
      return [{
        claim,
        kind: claim.statement.kind,
        subject: root(claim.statement.subject),
        object: root(claim.statement.object),
      }];
    });
  type Signed = typeof signed[number];
  const found: string[] = [];
  const bySubject = new Map<string, Signed[]>();
  for (const b of signed) {
    const others = bySubject.get(b.subject) ?? [];
    for (const a of others) {
      const same = a.object === b.object;
      const oneOnly = a.kind === "father" || a.kind === "mother" ||
        a.kind === "is";
      const isVsIsNot = (a.kind === "is" && b.kind === "is_not") ||
        (a.kind === "is_not" && b.kind === "is");
      if ((oneOnly && a.kind === b.kind && !same) || (isVsIsNot && same)) {
        found.push(
          `${a.claim.name} (${
            describe(file, a.claim.statement)
          }) and ${b.claim.name} (${
            describe(file, b.claim.statement)
          }) can't both stand.`,
        );
      }
    }
    bySubject.set(b.subject, [...others, b]);
  }

  const parents = (person: string) =>
    (bySubject.get(person) ?? []).filter((c) =>
      c.kind === "father" || c.kind === "mother"
    );
  const clear = new Set<string>();
  const climb = (person: string, line: string[]) => {
    if (line.includes(person)) {
      const loop = [...line.slice(line.indexOf(person)), person];
      found.push(
        `${nameOf(file, person)} would be their own ancestor: ${
          loop.join(", ")
        }.`,
      );
      return;
    }
    if (clear.has(person)) return;
    for (const p of parents(person)) climb(p.object, [...line, person]);
    clear.add(person);
  };
  for (const person of bySubject.keys()) climb(person, []);
  return found;
}
