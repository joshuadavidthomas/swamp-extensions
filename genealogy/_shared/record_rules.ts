import { z } from "npm:zod@4";
import { DateInput } from "./domain/dates.ts";
import { PersonId } from "./domain/events.ts";
import { PlaceInput } from "./domain/places.ts";
import { makerOf, modelOf, nameOf } from "./reader_backends.ts";
import { all, one, type StoredRecord } from "./runtime.ts";
import {
  decodeStoredNames,
  type NameMention,
  StoredDate,
  StoredPlace,
} from "./storage.ts";

export const Form = z.enum([
  "original", // the document itself, in hand
  "image", // a photograph or scan of the original
  "family_testimony", // what a relative wrote or told us
  "derivative", // a transcription, abstract or translation
  "index", // including data from a website's search or API
  "authored", // a published genealogy or history
  "public_tree", // FamilySearch Family Tree, WikiTree, Ancestry trees
]);
export type Form = z.infer<typeof Form>;

/** What a document is. Its `form` says how we have it: a will can be an image. */
export const Category = z.enum([
  "obituary",
  "article",
  "census",
  "will",
  "probate",
  "deed",
  "marriage",
  "death_cert",
  "military",
  "pension",
  "photo",
  "letter",
  "audio",
  "poem",
  "heirloom",
  "other",
]);

/** Shared citation fields accepted on input and stored on the record. */
const CitationBase = z.object({
  title: z.string(),
  form: Form.describe("What we hold or can reach, not what we wish we had"),
  legibility: z.enum(["handwritten", "damaged", "clear_print"])
    .default("handwritten")
    .describe(
      "Only clear_print may be read once. Filled-in forms are handwritten",
    ),
  copyOf: z.string().optional().describe(
    "Another record this was copied from. Copies count once",
  ),
  partOf: z.string().optional().describe(
    "Another record holding an earlier page of the same document, such as a household that runs onto the next census page. They count once",
  ),
  visibility: z.enum(["private", "shareable"]).default("private"),
  date: StoredDate.optional(),
  place: StoredPlace.optional(),
  category: Category.optional().describe("What the document is"),
  tags: z.array(Category).optional().describe(
    "What else it is or holds: an article with a photo and a poem",
  ),
  summary: z.string().max(300).optional().describe(
    "What it says, in a sentence or two, for lists and books. Never evidence",
  ),
  repository: z.string().optional(),
  locator: z.string().optional().describe("Reel, book, page, column, line"),
  url: z.string().optional(),
  part: z.string().optional().describe(
    "Which part of the scan to read, such as 'lines 15 to 23'. Don't say what you expect to find: readers see this",
  ),
  note: z.string().optional(),
});

/** A citation as it is saved. */
export const Citation = CitationBase.extend({
  partChangedAt: z.string().optional().describe(
    "When citation.part last changed, invalidating earlier readings and settlements",
  ),
});
export type Citation = z.infer<typeof Citation>;
/** A citation as a person or an agent gives it. Unclear dates are refused. */
export const Cite = CitationBase.extend({
  date: DateInput.optional().describe("As the record has it: by 2 May 1952"),
  place: PlaceInput.optional().describe("Smallest part first"),
}).refine(
  (c) => !(c.copyOf && c.partOf),
  "A record can be copyOf or partOf another record, not both.",
);

/**
 * Who a record may be about, so that it can be found again. It is never
 * evidence: no claim, trial, reader or judge looks at it.
 */
export const MayBeAbout = z.object({
  people: z.array(PersonId).describe(
    "Person IDs, such as ann-example. Empty when it is about nobody we know of",
  ),
  by: z.string().describe("Who thinks so"),
  at: z.string(),
});
export type MayBeAbout = z.infer<typeof MayBeAbout>;

export const ReadingBasis = z.object({
  scans: z.array(z.string()).describe(
    "Sorted sha256 checksums of the scans read",
  ),
  part: z.string().nullable().default(null).describe(
    "Citation part scope when the reading was started",
  ),
  disputeAt: z.string().nullable().default(null).describe(
    "Latest dispute timestamp when the reading was started",
  ),
});
export type ReadingBasis = z.infer<typeof ReadingBasis>;

export const Reading = z.object({
  reader: z.string().describe("Who read it: a person, or a model and run"),
  text: z.string().min(1).describe("Word for word, with doubts in [brackets]"),
  blind: z.boolean().default(false).describe(
    "True only when the reader had seen no earlier reading",
  ),
  sealed: z.boolean().optional().describe(
    "True when the reader had no way to look past the scan. False when it was only told not to",
  ),
  unclear: z.array(z.string()).default([]).describe(
    "Doubtful words, and what else they could say",
  ),
  hard: z.boolean().default(false).describe(
    "The reader wants someone else to read it too",
  ),
  basis: ReadingBasis.optional().describe(
    "Evidence snapshot (scan checksums, scope, dispute revision) captured before reading began",
  ),
  at: z.string(),
});
export type Reading = z.infer<typeof Reading>;

/** Snapshot of the scans, reading scope, and dispute revision for a record. */
export function readingBasisOf(data: StoredRecord[]): ReadingBasis {
  const pages = all(data, "scanInfo");
  const wanted = pages.filter((s) => s.read !== false);
  const chosen = wanted.length > 0 ? wanted : pages;
  const scans = chosen.map((s) => String(s.sha256 ?? s.file)).sort();
  const citation = one(data, "citation");
  const parsedPart = z.string().trim().min(1).safeParse(citation?.part);
  const part = parsedPart.success ? parsedPart.data : null;
  const dispute = one(data, "dispute");
  const parsedDisputeAt = z.string().safeParse(dispute?.at);
  const disputeAt = parsedDisputeAt.success ? parsedDisputeAt.data : null;
  return { scans, part, disputeAt };
}

/** True when two reading bases represent the exact same evidence revision. */
export function basisMatches(a: ReadingBasis, b: ReadingBasis): boolean {
  return a.part === b.part &&
    a.disputeAt === b.disputeAt &&
    a.scans.length === b.scans.length &&
    a.scans.every((s, i) => s === b.scans[i]);
}

export const Settlement = z.object({
  by: z.string(),
  differences: z.string().min(1).describe(
    "How the readings differ and why this one, or 'none that matter'",
  ),
  text: z.string().min(1).describe("The reading to use"),
  basis: ReadingBasis.optional().describe(
    "Evidence snapshot (scan checksums, scope, dispute revision) when settled",
  ),
  at: z.string(),
});
export type Settlement = z.infer<typeof Settlement>;

/**
 * How many more separate readings a record needs. When it needs two, only
 * blind ones count: someone who has seen a reading tends to agree with it.
 */
export function readingsLeft(data: StoredRecord[]): number {
  const needed = readersNeeded(data);
  const readings = currentReadings(data);
  const count = needed === 1
    ? readings.length
    : new Set(readings.filter((r) => r.blind).map((r) => r.reader)).size;
  return Math.max(0, needed - count);
}

export type Standing = {
  form: Form;
  copyOf: string | null;
  partOf: string | null;
  /** The citation says where someone else could find it. */
  findable: boolean;
  /** What still has to happen before this record can carry a claim. */
  problem: string | null;
  /** When what we think it says last changed. */
  changedAt: string;
};

export const UNCOMPARED = "has readings nobody has compared.";

const latestTimestamp = (values: string[]): string =>
  values.reduce((max, value) => (value > max ? value : max), "");

/**
 * When the record last needed reading afresh: a dispute, a scope change, or a
 * page added to it. Readings and failures from before then no longer count.
 */
export function unreadSince(data: StoredRecord[]): string {
  const pages = all(data, "scanInfo").filter((s) => s.read !== false);
  return latestTimestamp([
    String(one(data, "citation")?.partChangedAt ?? ""),
    ...[one(data, "dispute"), ...pages].map((d) => String(d?.at ?? "")),
  ]);
}

/** Readings of the record as it is now. ISO times compare as text. */
export function currentReadings(data: StoredRecord[]): Reading[] {
  const since = unreadSince(data);
  const basis = readingBasisOf(data);
  return all(data, "reading").map((r) => Reading.parse(r))
    .filter((r) => r.at > since && (!r.basis || basisMatches(r.basis, basis)));
}

/** The current settlement, if it post-dates the latest page/scope/dispute and matches the current basis. */
export function currentSettlement(data: StoredRecord[]): Settlement | null {
  const stored = one(data, "settlement");
  if (!stored) return null;
  const parsed = Settlement.safeParse(stored);
  if (!parsed.success) return null;
  const since = unreadSince(data);
  if (since && parsed.data.at <= since) return null;
  if (
    parsed.data.basis && !basisMatches(parsed.data.basis, readingBasisOf(data))
  ) {
    return null;
  }
  if (all(data, "reading").length > 0 && currentReadings(data).length === 0) {
    return null;
  }
  return parsed.data;
}

/** Everything stored on a `@josh/genealogy/record` behavior, decoded once at the read boundary. */
export type DecodedRecord = {
  citation: Citation | null;
  names: NameMention[];
  mayBeAbout: MayBeAbout | null;
  standing: Standing | null;
  readings: Reading[];
  settlement: Settlement | null;
  unreadSince: string;
  readingsLeft: number;
};

/** Decodes all resources of a `@josh/genealogy/record` behavior into typed domain data. */
export function decodeRecord(data: StoredRecord[]): DecodedRecord {
  const storedCitation = one(data, "citation");
  const citation = storedCitation ? Citation.parse(storedCitation) : null;
  const storedAbout = one(data, "mayBeAbout");
  const parsedAbout = storedAbout ? MayBeAbout.safeParse(storedAbout) : null;
  const mayBeAbout = parsedAbout?.success ? parsedAbout.data : null;
  return {
    citation,
    names: decodeStoredNames(data),
    mayBeAbout,
    standing: standingOf(data),
    readings: currentReadings(data),
    settlement: currentSettlement(data),
    unreadSince: unreadSince(data),
    readingsLeft: citation ? readingsLeft(data) : 0,
  };
}

/** How many people must read this separately before it can be used. */
export function readersNeeded(data: StoredRecord[]): 1 | 2 {
  const { form, legibility } = Citation.parse(one(data, "citation"));
  if (form === "family_testimony") return 1;
  const easy = legibility === "clear_print" && !one(data, "dispute") &&
    !currentReadings(data).some((r) => r.hard);
  return easy ? 1 : 2;
}

export function standingOf(data: StoredRecord[] | undefined): Standing | null {
  const stored = one(data, "citation");
  if (!data || !stored) return null;
  const citation = Citation.parse(stored);
  const dispute = one(data, "dispute");
  const settlement = currentSettlement(data);
  const readings = currentReadings(data);
  const latest = latestTimestamp(readings.map((r) => r.at));
  const left = readingsLeft(data);
  return {
    form: citation.form,
    copyOf: citation.copyOf ?? null,
    partOf: citation.partOf ?? null,
    findable: [citation.repository, citation.locator, citation.url]
      .some((s) => !!s?.trim()),
    problem: problemWith(),
    changedAt: latestTimestamp([
      latest,
      String(settlement?.at ?? ""),
      String(dispute?.at ?? ""),
    ]),
  };

  function problemWith(): string | null {
    const { form } = citation;
    if (!["original", "image", "family_testimony"].includes(form)) {
      return `only ${/^[aeiou]/.test(form) ? "an" : "a"} ${
        form.replace("_", " ")
      }. Find and read the original or an image of it.`;
    }
    if (form === "image" && all(data, "scanInfo").length === 0) {
      return "called an image, but no scan is stored.";
    }
    if (readings.length === 0) {
      if (dispute) return "disputed, and not read again.";
      return all(data, "reading").length > 0
        ? "has a new page, and has not been read again."
        : "has not been read.";
    }
    if (left > 0) {
      return `needs ${
        left === 1 ? "another reading" : `${left} readings`
      } by someone who hasn't seen the others.`;
    }
    if (readings.length > 1 && String(settlement?.at ?? "") <= latest) {
      return UNCOMPARED;
    }
    return null;
  }
}

// Some bracketed headers include names or dates. Only discard page labels
// with a number and, optionally, a generic description of the layout.
const pageLabel =
  /^(?:Page\s+\d+|\[Page\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)(?:\s+[-–—]\s+(?:header|heading|masthead|newspaper page|front|back|left|right))?\])$/i;

/** Never fold case, accents, word boundaries or numbers in the body. */
function laidOut(text: string) {
  const lines = text.trim().split(/\r\n?|\n/);
  let start = 0;
  let end = lines.length;
  let labels = 0;
  const margin = (line: string) => {
    if (!line.trim()) return true;
    if (!pageLabel.test(line.trim())) return false;
    labels++;
    return true;
  };
  while (start < end && margin(lines[start])) start++;
  while (end > start && margin(lines[end - 1])) end--;
  const body = lines.slice(start, end).join("\n")
    .replace(/(\p{L})-[ \t]*\n[ \t]*(?=\p{Ll})/gu, "$1")
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/\s+/g, " ").trim();
  return { body, labels };
}

/** Keep an actual reading, never the text used for comparison. */
export function autoSettlement(data: StoredRecord[]) {
  if (standingOf(data)?.problem !== UNCOMPARED) return null;
  const readings = currentReadings(data);
  if (
    readings.length !== 2 ||
    readings.some((r) =>
      !r.blind || r.hard || r.unclear.length ||
      /\[\s*(?:\?|illegible)\s*\]/i.test(r.text) ||
      !r.reader.trim()
    )
  ) return null;
  const [a, b] = readings.sort((x, y) => x.reader.localeCompare(y.reader));
  const reader = (r: Reading) => nameOf(r.reader.trim()).trim().toLowerCase();
  const company = (r: Reading) =>
    makerOf(modelOf(r.reader.trim()).trim()).toLowerCase();
  const first = laidOut(a.text);
  const second = laidOut(b.text);
  if (
    !reader(a) || !reader(b) || !company(a) || !company(b) ||
    reader(a) === reader(b) ||
    company(a) === company(b) || first.body !== second.body ||
    !/[\p{L}\p{N}]/u.test(first.body)
  ) return null;
  return {
    by: "auto-settle",
    differences:
      "Exact unanimous match across two blind readings (minor header/whitespace formatting only); zero unclear flags.",
    text: second.labels > first.labels ? b.text : a.text,
  };
}
