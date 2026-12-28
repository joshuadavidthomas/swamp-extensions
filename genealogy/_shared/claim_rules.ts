import { z } from "npm:zod@4";
import { NameRef, PersonId } from "./domain/events.ts";
import { all, one, type StoredRecord } from "./runtime.ts";
import type { Standing } from "./record_rules.ts";

export const Kind = z.enum([
  "father", // object is subject's father
  "mother", // object is subject's mother
  "spouse", // object married subject
  "is", // the name in a record (subject) is this person (object)
  "is_not", // the name in a record (subject) is not this person (object)
  "same_person", // two people on file are one
  "fact", // something about subject that records disagree on
]);

const RelationStatement = (
  kind: "father" | "mother" | "spouse" | "same_person",
) =>
  z.object({
    kind: z.literal(kind),
    subject: PersonId.describe('A person, such as "ann-example"'),
    object: PersonId.describe("The other person"),
  });

const IdentityStatement = (kind: "is" | "is_not") =>
  z.object({
    kind: z.literal(kind),
    subject: NameRef.describe('A name in a record, such as "will-1820#m1"'),
    object: PersonId.describe("The person on file"),
  });

const FactStatement = z.object({
  kind: z.literal("fact"),
  subject: PersonId.describe('A person, such as "ann-example"'),
  fact: z.string().min(1).describe('e.g. "died November 1849"'),
});

/** Discriminated union of genealogical claim statements; illegal combinations are unrepresentable. */
export const Statement = z.discriminatedUnion("kind", [
  RelationStatement("father"),
  RelationStatement("mother"),
  RelationStatement("spouse"),
  RelationStatement("same_person"),
  IdentityStatement("is"),
  IdentityStatement("is_not"),
  FactStatement,
]);
export type Statement = z.infer<typeof Statement>;

export const Evidence = z.object({
  record: z.string().describe("Name of the record behavior"),
  effect: z.enum(["supports", "contradicts"]),
  direct: z.boolean().describe("The record states this outright"),
  informed: z.boolean().default(false).describe(
    "Made near the event by someone likely to know. Not a guess about later copies or informants",
  ),
  informant: z.string().optional().describe(
    "Who gave the information, and how they knew. Needed with informed",
  ),
  knewThem: z.boolean().optional().describe(
    "Family testimony only: whoever said it knew these people personally. Leave it out for a story passed down",
  ),
  names: z.array(z.string()).default([]).describe(
    "IDs of the names in the record this leans on, like will-1820#m1",
  ),
  says: z.string().min(1).describe("What the record says about this"),
  answer: z.string().optional().describe(
    "For contradicting evidence: why it does not defeat the claim",
  ),
  at: z.string(),
});
export type Evidence = z.infer<typeof Evidence>;

export const Confidence = z.enum(["proven", "probable"]);
export const Case = z.object({
  by: z.string(),
  confidence: Confidence,
  argument: z.string().min(1).describe(
    "Why these records are about these people",
  ),
  searched: z.string().default("").describe("Where we looked, and what for"),
  rivals: z.array(z.object({
    who: z.string(),
    ruledOutBy: z.string().default("").describe("Empty if still possible"),
  })).default([]),
  unread: z.array(z.string()).default([]).describe(
    "Known records that could settle this and have not been read",
  ),
  at: z.string(),
});
export type Case = z.infer<typeof Case>;

/** One judge's verdict. Judges don't see each other's until the panel decides. */
export const Verdict = Case.omit({ confidence: true }).extend({
  model: z.string().min(1).describe("The model judging, such as gpt-6.3-astra"),
  vote: z.enum(["proven", "probable", "reject"]),
  weakestPoint: z.string().min(1),
  leads: z.array(z.object({
    what: z.string().min(1).describe(
      "The exact record, and what it would settle",
    ),
    promise: z.enum(["high", "medium", "low"]).default("medium"),
  })).default([]).describe("What to look for if the panel rejects the claim"),
  basis: z.string().describe("The evidence as it stood"),
});
export type Verdict = z.infer<typeof Verdict>;

/** What a panel decided. */
export const Ruling = z.object({
  outcome: Verdict.shape.vote,
  votes: z.string().describe('Such as "2-1"'),
  unanimous: z.boolean(),
  judges: z.array(z.string()),
  dissent: z.array(z.string()).describe("What the outvoted judge objected to"),
  admitted: z.boolean().describe("The panel let it into the tree"),
  note: z.string().describe("Why a unanimous claim still waits for the owner"),
  leadsFor: z.array(z.string()).describe("Questions given the judges' leads"),
  at: z.string(),
});
export type Ruling = z.infer<typeof Ruling>;

export const Decision = z.object({
  claim: z.string(),
  from: z.enum(["owner", "panel"]).default("owner"),
  decision: z.enum(["approved", "sent_back"]),
  by: z.string(),
  reason: z.string(),
  basis: z.record(z.string(), z.string()).describe(
    "When each thing they saw last changed",
  ),
  firsthand: z.boolean().optional().describe(
    "The owner knows this from their own life, like who their parents are",
  ),
  at: z.string(),
});
export type Decision = z.infer<typeof Decision>;

export type Claim = {
  name: string;
  statement: Statement;
  reason: string;
  evidence: Evidence[];
  case: Case | null;
  setAside: { reason: string; at: string } | null;
  verdicts: Verdict[];
  ruling: Ruling | null;
};

export function readClaim(name: string, data: StoredRecord[]): Claim | null {
  const proposal = one(data, "proposal");
  if (!proposal) return null;
  const setAside = one(data, "setAside");
  const stored = one(data, "case");
  const ruling = one(data, "ruling");
  return {
    name,
    statement: Statement.parse(proposal.statement),
    reason: String(proposal.reason),
    evidence: data.filter((d) => d.specName === "evidence")
      .map((d) => Evidence.parse(d.attributes)),
    case: stored ? Case.parse(stored) : null,
    setAside: setAside
      ? { reason: String(setAside.reason), at: String(setAside.at) }
      : null,
    verdicts: all(data, "verdict").map((v) => Verdict.parse(v)),
    ruling: ruling ? Ruling.parse(ruling) : null,
  };
}

export type Records = { get(name: string): Standing | null | undefined };
/** "name|person" pairs a signed is_not claim has ruled out. */
export type RuledOut = Set<string>;

export function peopleIn(statement: Statement): string[] {
  switch (statement.kind) {
    case "fact":
      return [statement.subject];
    case "is":
    case "is_not":
      return [statement.object];
    case "father":
    case "mother":
    case "spouse":
    case "same_person":
      return [statement.subject, statement.object];
  }
}

/** Everything between this claim and being ready. Empty means ready. */
export function problemsWith(
  claim: Claim,
  records: Records,
  ruledOut: RuledOut = new Set(),
): string[] {
  const problems: string[] = [];
  const support = claim.evidence.filter((e) => e.effect === "supports");
  const usable: Evidence[] = [];
  const pointers: string[] = [];
  for (const e of support) {
    const standing = records.get(e.record);
    const wrong = claim.statement.kind === "is_not" ? undefined : e.names
      .flatMap((n) => peopleIn(claim.statement).map((p) => `${n}|${p}`))
      .find((pair) => ruledOut.has(pair));
    if (wrong) {
      const [name, person] = wrong.split("|");
      problems.push(`${name} has been ruled out as ${person}.`);
    } else if (!standing) problems.push(`${e.record}: not on file.`);
    else if (!standing.problem) usable.push(e);
    else if (
      ["original", "image", "family_testimony"].includes(standing.form)
    ) {
      problems.push(`${e.record}: ${standing.problem}`);
    } else pointers.push(`${e.record}: ${standing.problem}`);
  }
  if (support.length === 0) problems.push("No supporting evidence is cited.");
  else if (usable.length === 0 && problems.length === 0) {
    problems.push(...pointers);
  }
  for (const e of claim.evidence) {
    if (e.effect === "contradicts" && !e.answer) {
      problems.push(`${e.record}: contradicts the claim and is unanswered.`);
    }
  }
  if (claim.case?.confidence === "proven") {
    problems.push(...provenProblems(claim.case, usable, records));
  }
  return problems;
}

function parentLinks(standing: Standing | null | undefined): string[] {
  const out: string[] = [];
  if (standing?.copyOf) out.push(standing.copyOf);
  if (standing?.partOf && !out.includes(standing.partOf)) {
    out.push(standing.partOf);
  }
  return out;
}

function reachableAncestors(record: string, records: Records): Set<string> {
  const seen = new Set<string>();
  const stack = [record];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of parentLinks(records.get(node))) {
      if (!seen.has(next)) stack.push(next);
    }
  }
  return seen;
}

/**
 * Count independent original documents among cited records. Two records that
 * share any reachable `copyOf`/`partOf` ancestor belong to the same connected
 * document component and count once, even under dual-linked or cyclic graphs.
 */
export function independentOriginals(
  recordNames: string[],
  records: Records,
): number {
  const unique = [...new Set(recordNames)];
  const byAncestor = new Map<string, number[]>();
  for (const [idx, rec] of unique.entries()) {
    for (const anc of reachableAncestors(rec, records)) {
      const group = byAncestor.get(anc);
      if (group) group.push(idx);
      else byAncestor.set(anc, [idx]);
    }
  }
  const parent = unique.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const group of byAncestor.values()) {
    const root = find(group[0]);
    for (let i = 1; i < group.length; i++) {
      parent[find(group[i])] = root;
    }
  }
  return new Set(unique.map((_, i) => find(i))).size;
}

/**
 * The document a record belongs to. Copies and further pages aren't new ones.
 * Follows both `copyOf` and `partOf` links; if a graph contains a cycle or
 * dual links, every node in that subgraph maps to the same canonical ID so
 * cyclic copies can never count as two independent originals.
 */
export function wholeOf(record: string, records: Records): string {
  const roots = new Set<string>();
  const cycleMembers = new Set<string>();
  const pathIndex = new Map<string, number>();
  const path: string[] = [];
  const visited = new Set<string>();

  const walk = (node: string) => {
    const cycleAt = pathIndex.get(node);
    if (cycleAt !== undefined) {
      for (const member of path.slice(cycleAt)) cycleMembers.add(member);
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    const nexts = parentLinks(records.get(node));
    if (nexts.length === 0) {
      roots.add(node);
      return;
    }
    pathIndex.set(node, path.length);
    path.push(node);
    for (const next of nexts) walk(next);
    path.pop();
    pathIndex.delete(node);
  };

  walk(record);
  if (cycleMembers.size === 0 && roots.size === 1) {
    return [...roots][0]!;
  }
  const canonical = [...roots, ...cycleMembers];
  if (canonical.length === 0) return record;
  return canonical.reduce((min, item) => (item < min ? item : min));
}

function provenProblems(
  { searched, rivals, unread }: Case,
  usable: Evidence[],
  records: Records,
): string[] {
  const told = (e: Evidence) =>
    records.get(e.record)?.form === "family_testimony";
  // A relative who knew the people counts. A story passed down reaches probable.
  const weighed = usable.filter((e) => !told(e) || e.knewThem);
  const documents = weighed.filter((e) => records.get(e.record)?.findable);
  const stated = documents.some((e) =>
    e.direct && e.informed && (!told(e) || !!e.informant?.trim())
  );
  const originalCount = independentOriginals(
    documents.filter((e) => !told(e)).map((e) => e.record),
    records,
  );
  const problems: string[] = [];
  if (!stated && originalCount < 2) {
    problems.push(
      "Proven needs a record that states this outright, made by someone likely to know, or at least two independent originals.",
      ...weighed.filter((e) => !documents.includes(e)).map((e) =>
        `${e.record}: its citation doesn't say where to find it, so it can't count here. Add a repository, locator or url.`
      ),
    );
  }
  // Even a record that says so outright may have others against it.
  if (!searched.trim()) {
    problems.push("Proven needs a note of what was searched.");
  }
  // Even a record that states it outright may be about someone else.
  for (const { who, ruledOutBy } of rivals) {
    if (!ruledOutBy) problems.push(`${who} is still possible.`);
  }
  for (const record of unread) problems.push(`Not read yet: ${record}`);
  return problems.length > 0 ? [...problems, "It can still be probable."] : [];
}

/** Evidence that leans on someone knowing, without saying who they were. */
export const unnamedInformants = (claim: Claim): string[] =>
  claim.evidence.filter((e) =>
    e.effect === "supports" && e.informed && !e.informant?.trim()
  ).map((e) =>
    `${e.record}: marked informed, without saying who gave the information and how they knew. Cite it again with informant.`
  );

export type Basis = Record<string, string>;

/** Key for a cited record inside a claim basis, avoiding collision with `"case"`. */
export const basisRecordKey = (record: string): string =>
  record === "case" ? "record:case" : record;

const basisDisplayKey = (key: string): string =>
  key === "record:case" ? "case" : key;

/** What a sign-off covers. If any of it changes, the sign-off lapses. */
export function basisOf(
  claim: Claim,
  records: Records,
): Basis {
  return Object.fromEntries([
    ["case", claim.case?.at ?? ""],
    ...claim.evidence.map((e) => [
      basisRecordKey(e.record),
      `${e.effect} ${e.at} ${records.get(e.record)?.changedAt ?? ""}`,
    ]),
  ]);
}

/** How sure the tree is. Knowing someone firsthand is primary evidence. */
export function confidenceOf(
  claim: Claim & { decision: Decision | null },
): Case["confidence"] | undefined {
  const { decision } = claim;
  return decision?.decision === "approved" && decision.firsthand
    ? "proven"
    : claim.case?.confidence;
}

/** What a person was looking at when they decided, by claim, as basisOf gives it. */
export const Seen = z.record(z.string(), Decision.shape.basis);
export type Seen = z.infer<typeof Seen>;

const ownValue = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** Claims that aren't as they were shown. Even new support counts: nobody saw it. */
export function notAsSeen(
  claims: Claim[],
  records: Records,
  seen: Seen,
): string[] {
  return claims.flatMap((claim) => {
    const previous = ownValue(seen, claim.name);
    const current = basisOf(claim, records);
    if (!previous) return [`${claim.name}: it wasn't shown.`];
    const changed = [
      ...new Set([...Object.keys(previous), ...Object.keys(current)]),
    ]
      .filter((k) => ownValue(previous, k) !== ownValue(current, k))
      .map((k) => k === "case" ? "the argument" : basisDisplayKey(k));
    return changed.length > 0
      ? [`${claim.name}: changed since it was shown (${changed.join(", ")}).`]
      : [];
  });
}

/** Records that speak against a claim, and didn't when it was decided. */
const againstSince = (
  signed: Record<string, string>,
  current: Record<string, string>,
) =>
  Object.keys(current)
    .filter((k) =>
      k !== "case" &&
      current[k].startsWith("contradicts") &&
      !ownValue(signed, k)?.startsWith("contradicts")
    )
    .map((k) => `${basisDisplayKey(k)} now speaks against it.`);

/** Extra support leaves a sign-off alone. Anything else reopens it. */
export function changesSince(
  signed: Record<string, string>,
  current: Record<string, string>,
): string[] {
  return [
    ...Object.keys(signed).filter((k) => signed[k] !== ownValue(current, k))
      .map((k) =>
        k === "case"
          ? "The argument was rewritten."
          : `${basisDisplayKey(k)} changed.`
      ),
    ...Object.keys(current)
      .filter((k) =>
        k !== "case" && !Object.hasOwn(signed, k) &&
        current[k].startsWith("contradicts")
      )
      .map((k) => `${basisDisplayKey(k)} now speaks against it.`),
  ];
}

export type Status =
  | "draft" // still being worked on
  | "ready" // waiting for a first decision
  | "signed_off" // the only status that counts in the tree
  | "changed" // was signed off, then something it rests on changed
  | "sent_back"
  | "set_aside";

export type ClaimStatus = { status: Status; why: string[] };

export function statusOf(
  claim: Claim,
  records: Records,
  decision: Decision | null,
  ruledOut: RuledOut = new Set(),
): ClaimStatus {
  const readyAt = claim.case?.at ?? "";
  if (decision?.decision === "approved" && decision.firsthand) {
    if (claim.setAside && claim.setAside.at >= decision.at) {
      return { status: "set_aside", why: [claim.setAside.reason] };
    }
    // What they know firsthand doesn't rest on the records, so only new evidence
    // against it brings it back.
    const why = againstSince(decision.basis, basisOf(claim, records));
    return { status: why.length > 0 ? "changed" : "signed_off", why };
  }
  if (claim.setAside && claim.setAside.at >= readyAt) {
    return { status: "set_aside", why: [claim.setAside.reason] };
  }
  if (decision?.decision === "sent_back" && decision.at >= readyAt) {
    return {
      status: "sent_back",
      why: [decision.reason || "Sent back by the owner."],
    };
  }
  const { ruling } = claim;
  if (ruling?.outcome === "reject" && ruling.at >= readyAt) {
    return {
      status: "draft",
      why: [`Judges rejected it ${ruling.votes}. ${ruling.note}`.trim()],
    };
  }
  const problems = problemsWith(claim, records, ruledOut);
  if (decision?.decision === "approved") {
    const why = [
      ...changesSince(decision.basis, basisOf(claim, records)),
      ...problems,
    ];
    return { status: why.length > 0 ? "changed" : "signed_off", why };
  }
  return claim.case && problems.length === 0
    ? { status: "ready", why: [] }
    : { status: "draft", why: problems };
}
