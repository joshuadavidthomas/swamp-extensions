import {
  basisOf,
  confidenceOf,
  type Decision,
  problemsWith,
} from "./claim_rules.ts";
import {
  canKnowFirsthand,
  contradictions,
  type File,
  withDecisions,
} from "./file.ts";

export type DecideResult = { decisions: Decision[]; problems: string[] };

/** Judge a batch by how the whole file would stand with all of it approved. */
export function decide(
  file: File,
  { claims, by, note, from = "owner", firsthand = false }: {
    claims: string[];
    by: string;
    note: string;
    from?: Decision["from"];
    firsthand?: boolean;
  },
  at: string,
): DecideResult {
  const decisions: Decision[] = [];
  const problems: string[] = [];
  for (const name of new Set(claims)) {
    const claim = file.claims.find((c) => c.name === name);
    if (!claim) {
      problems.push(`${name}: no such claim.`);
      continue;
    }
    if (firsthand && !canKnowFirsthand(file, claim, at)) {
      problems.push(
        `${name}: this is too long ago for anyone living to know firsthand. It needs records.`,
      );
      continue;
    }
    // Knowing it firsthand needs no case, so drafts count too.
    const open = firsthand && claim.status !== "set_aside" &&
      !(claim.status === "signed_off" && claim.decision?.from === "owner" &&
        confidenceOf(claim) === "proven");
    const waiting = open || claim.status === "ready" ||
      claim.status === "changed" &&
        problemsWith(claim, file.records, file.ruledOut).length === 0;
    if (!waiting) {
      problems.push(
        [`${name}: it is ${claim.status.replace("_", " ")}.`, ...claim.why]
          .join(" "),
      );
      continue;
    }
    const entry: Decision = {
      claim: name,
      from,
      decision: "approved",
      by,
      reason: note,
      basis: basisOf(claim, file.records),
      at,
    };
    if (firsthand) entry.firsthand = firsthand;
    decisions.push(entry);
  }
  const after = withDecisions(file, decisions);
  for (const { claim: name } of decisions) {
    const claim = after.claims.find((c) => c.name === name)!;
    if (claim.status !== "signed_off") {
      problems.push(`${name}: ${claim.why.join(" ")}`);
    }
  }
  const already = new Set(contradictions(file));
  problems.push(...contradictions(after).filter((c) => !already.has(c)));
  return { decisions, problems };
}
