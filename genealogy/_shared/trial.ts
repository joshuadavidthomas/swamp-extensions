import {
  basisOf,
  type Claim,
  type Records,
  type Verdict,
} from "./claim_rules.ts";

/** Any change to the evidence, even more support, starts a new trial. */
export function evidenceNow(claim: Claim, records: Records): string {
  const { case: _case, ...evidence } = basisOf(claim, records);
  return JSON.stringify(Object.entries(evidence).sort());
}

/** Verdicts on the evidence as it stands now. */
export const votesOn = (claim: Claim, records: Records) =>
  claim.verdicts.filter((v) => v.basis === evidenceNow(claim, records));

/** What the judges decided, or null if another is needed. Two of three win. */
export function tally(votes: Verdict[]) {
  if (votes.length < 2) return null;
  const count = (vote: Verdict["vote"]) =>
    votes.filter((v) => v.vote === vote).length;
  const outcome =
    (["proven", "probable", "reject"] as const).find((v) => count(v) > 1) ??
      // One of each: two of the three think it is at least probable.
      (votes.length > 2 ? "probable" : null);
  if (!outcome) return null;
  const won = votes.filter((v) =>
    v.vote === outcome || count(outcome) === 1 && v.vote !== "reject"
  );
  return {
    outcome,
    won,
    lost: votes.filter((v) => !won.includes(v)),
    unanimous: count(outcome) === votes.length,
    votes: `${won.length}-${votes.length - won.length}`,
  };
}
