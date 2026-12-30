import {
  type Case,
  type Decision,
  problemsWith,
  type Ruling,
  unnamedInformants,
  type Verdict,
} from "./claim_rules.ts";
import { decide } from "./decide.ts";
import { type File, type JudgedClaim, withClaim } from "./file.ts";
import { makerOf } from "./reader_backends.ts";
import { tally, votesOn } from "./trial.ts";

/**
 * What a new trial needs before anyone may call it proven. Kept out of
 * `problemsWith`, so that links settled before these rules stay settled.
 */
export const beforeProven = (
  claim: JudgedClaim,
  unsearched: boolean,
  onlineToGet: string[] = [],
) => [
  ...unnamedInformants(claim),
  ...(unsearched
    ? [
      "No saved search looks for these names. Search for records that could go against it first.",
    ]
    : []),
  ...onlineToGet.map((item) =>
    `Online record still unfetched: ${item}. Queue or fetch it before judging, or close/reclassify it in to_get.`
  ),
];

/** Why this judge can't vote now, or null. */
export function cannotVote(
  file: File,
  claim: JudgedClaim,
  verdict: Verdict,
  unsearched = false,
  onlineToGet: string[] = [],
): string | null {
  if (claim.status === "signed_off") return "It is already in the tree.";
  if (claim.status === "set_aside") {
    return `It was set aside: ${claim.why.join(" ")}`;
  }
  const votes = votesOn(claim, file.records);
  if (tally(votes)) {
    return "The judges have decided. New evidence is needed for a new trial.";
  }
  const maker = makerOf(verdict.model);
  if (votes.some((v) => makerOf(v.model) === maker)) {
    return `A ${maker} model has already judged this. The next judge must come from another company.`;
  }
  if (verdict.vote === "reject") return null;
  const problems = [
    ...problemsWith(
      { ...claim, case: caseFrom([verdict], verdict.vote, verdict.at) },
      file.records,
      file.ruledOut,
    ),
    ...(verdict.vote === "proven"
      ? beforeProven(claim, unsearched, onlineToGet)
      : []),
  ];
  return problems.length > 0
    ? `This can't be called ${verdict.vote} yet:\n${
      problems.map((p) => `- ${p}`).join("\n")
    }`
    : null;
}

/** One case out of what the judges who agreed said. */
function caseFrom(
  won: Verdict[],
  confidence: Case["confidence"],
  at: string,
): Case {
  const said = (pick: (v: Verdict) => string) =>
    won.map((v) => won.length > 1 ? `${v.model}: ${pick(v)}` : pick(v))
      .join("\n\n");
  return {
    by: won.map((v) => v.model).join(" and "),
    confidence,
    argument: said((v) => `${v.argument} Weakest point: ${v.weakestPoint}`),
    searched: won.some((v) => v.searched) ? said((v) => v.searched) : "",
    rivals: won.flatMap((v) => v.rivals),
    unread: [...new Set(won.flatMap((v) => v.unread))],
    at,
  };
}

export type Hearing = {
  ruling: Ruling | null;
  case: Case | null;
  admission: Decision | null;
  leads: Verdict["leads"];
};

/** Add a verdict, and settle the claim if that decides it. */
export function hear(file: File, name: string, verdict: Verdict): Hearing {
  const claim = file.claims.find((c) => c.name === name);
  if (!claim) throw new Error(`There is no claim called ${name}.`);
  const votes = [...votesOn(claim, file.records), verdict];
  const result = tally(votes);
  const nothing = { ruling: null, case: null, admission: null, leads: [] };
  if (!result) return nothing;
  const { outcome, unanimous, won, lost } = result;
  const { at } = verdict;
  const ruling: Ruling = {
    outcome,
    votes: result.votes,
    unanimous,
    judges: votes.map((v) => v.model),
    dissent: lost.map((v) =>
      `${v.model} said ${v.vote}: ${v.weakestPoint} ${v.argument}`
    ),
    admitted: false,
    note: "",
    leadsFor: [],
    at,
  };
  if (outcome === "reject") {
    ruling.note = won.map((v) => v.weakestPoint).join(" ");
    return { ...nothing, ruling, leads: won.flatMap((v) => v.leads) };
  }
  const agreed = caseFrom(won, outcome, at);
  const decided = { ruling, case: agreed, admission: null, leads: [] };
  if (outcome !== "proven" || !unanimous) return decided;
  if (claim.decision?.decision === "sent_back") {
    // Judges can't overrule the owner.
    ruling.note =
      "The owner sent this back before, so the judges can't let it in.";
    return decided;
  }
  const { decisions, problems } = decide(
    withClaim(file, { ...claim, case: agreed, ruling, decision: null }),
    { claims: [name], by: "panel", from: "panel", note: "" },
    at,
  );
  if (problems.length > 0) {
    ruling.note = `The judges couldn't let it in. ${problems.join(" ")}`;
    return decided;
  }
  ruling.admitted = true;
  return { ...decided, admission: decisions[0] };
}
