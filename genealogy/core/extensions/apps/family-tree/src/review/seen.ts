import {
  type ClaimDetail,
  latestTimestamp,
  type RecordDetail,
} from "../data/stored.ts";

/** When each thing on the page last changed. Matches `basisOf` in the extension. */
export type Basis = Record<string, string>;

const changedAt = (record: RecordDetail | undefined) =>
  !record?.citation ? "" : latestTimestamp([
    ...record.readings.map((r) => r.at),
    record.settlement?.at,
    record.dispute?.at,
  ]);

const basisRecordKey = (record: string) =>
  record === "case" ? "record:case" : record;

/**
 * Worked out from what is being shown, never from the tree's summary, so that
 * approving can't cover something the page didn't have.
 */
export function basisShown(
  claim: ClaimDetail,
  records: Map<string, RecordDetail>,
): Basis {
  return Object.fromEntries([
    ["case", claim.case?.at ?? ""],
    ...claim.evidence.map((e) => [
      basisRecordKey(e.record),
      `${e.effect} ${e.at} ${changedAt(records.get(e.record))}`,
    ]),
  ]);
}

export const sameBasis = (a: Basis, b: Basis) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every((key) => Object.hasOwn(b, key) && a[key] === b[key]);

export type Refusal = {
  /** What the method said about each claim. */
  byClaim: Map<string, string>;
  /** Problems with the batch rather than with one claim. */
  rest: string[];
};

const BOTH = /^(\S+) \((.+)\) and (\S+) \((.+)\) can't both stand\.$/;

/** `sign-off` answers with one line for each problem, starting with the claim. */
export function readRefusal(message: string, claims: string[]): Refusal {
  const byClaim = new Map<string, string>();
  const rest: string[] = [];
  const add = (claim: string, text: string) => {
    const said = text[0].toUpperCase() + text.slice(1);
    const before = byClaim.get(claim);
    byClaim.set(claim, before ? `${before} ${said}` : said);
  };
  for (const line of message.split("\n")) {
    const text = line.replace(/^- /, "").trim();
    if (!text || /^Nothing was (approved|sent back)\.$/.test(text)) continue;
    const both = BOTH.exec(text);
    const rivals = both ? [both[1], both[3]].filter((c) => claims.includes(c)) : [];
    if (both && rivals.length > 0) {
      for (const claim of rivals) {
        const other = claim === both[1] ? both[4] : both[2];
        add(claim, `it can't stand beside "${other}".`);
      }
      continue;
    }
    const claim = claims.find((name) => text.startsWith(`${name}: `));
    if (!claim) {
      rest.push(text);
      continue;
    }
    add(claim, text.slice(claim.length + 2));
  }
  return { byClaim, rest };
}
