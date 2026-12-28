import { z } from "npm:zod@4";
import { filled } from "./raw.ts";

export type MonthEntry = {
  readonly number: number;
  readonly name: string;
  readonly gedcom: string;
};

export const MONTHS: readonly MonthEntry[] = [
  { number: 1, name: "january", gedcom: "JAN" },
  { number: 2, name: "february", gedcom: "FEB" },
  { number: 3, name: "march", gedcom: "MAR" },
  { number: 4, name: "april", gedcom: "APR" },
  { number: 5, name: "may", gedcom: "MAY" },
  { number: 6, name: "june", gedcom: "JUN" },
  { number: 7, name: "july", gedcom: "JUL" },
  { number: 8, name: "august", gedcom: "AUG" },
  { number: 9, name: "september", gedcom: "SEP" },
  { number: 10, name: "october", gedcom: "OCT" },
  { number: 11, name: "november", gedcom: "NOV" },
  { number: 12, name: "december", gedcom: "DEC" },
];

export const GEDCOM_MONTHS: readonly string[] = MONTHS.map((m) => m.gedcom);

const MIN_MONTH_PREFIX_LENGTH = 3;
const YEAR_HINT_PATTERN = /(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/;

function lookupMonth(word: string): number | undefined {
  if (word.length < MIN_MONTH_PREFIX_LENGTH) return undefined;
  return MONTHS.find((m) => m.name.startsWith(word))?.number;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const Year = z.number().int().min(1000).max(9999);
const Month = z.number().int().min(1).max(12);
const Day = z.number().int().min(1).max(31);

/** As much of a date as is known: year, year-month, or real calendar day. */
const YearPoint = z.strictObject({ year: Year });
const YearMonthPoint = z.strictObject({ year: Year, month: Month });
const YearMonthDayPoint = z.strictObject({
  year: Year,
  month: Month,
  day: Day,
}).refine(
  ({ year, month, day }) => day <= daysInMonth(year, month),
  "Not a real calendar day.",
);

export const CalendarPoint = z.union([
  YearMonthDayPoint,
  YearMonthPoint,
  YearPoint,
]);
export type CalendarPoint = z.infer<typeof CalendarPoint>;

const RawText = z.string().min(1).describe(
  "The words exactly as they were given",
);
export const SortKey = z.string().regex(/^\d{4}(-\d\d){0,2}$/).describe(
  "Where it goes on a timeline: YYYY, YYYY-MM or YYYY-MM-DD. For a phrase it is only a hint, like GEDCOM's SDATE",
);

const pad = (n: number, to = 2) => String(n).padStart(to, "0");

export function sortKeyOf(point: CalendarPoint): string {
  const parts = [pad(point.year, 4)];
  if ("month" in point) parts.push(pad(point.month));
  if ("day" in point) parts.push(pad(point.day));
  return parts.join("-");
}

/** Backwards only if it is so as far as both points specify. */
export function pointsInOrder(
  start: CalendarPoint,
  end: CalendarPoint,
): boolean {
  const a = sortKeyOf(start);
  const b = sortKeyOf(end);
  const known = Math.min(a.length, b.length);
  return a.slice(0, known) <= b.slice(0, known);
}

const ExactDate = z.strictObject({
  kind: z.literal("exact"),
  raw: RawText,
  start: CalendarPoint,
  sort: SortKey,
  inferred: z.literal(true).optional().describe(
    "True when raw used a site-specific format rather than a self-evident exact date",
  ),
});

const AboutDate = z.strictObject({
  kind: z.literal("about"),
  raw: RawText,
  start: CalendarPoint,
  sort: SortKey,
});

const BeforeDate = z.strictObject({
  kind: z.literal("before"),
  raw: RawText,
  start: CalendarPoint,
  sort: SortKey,
});

const ByDate = z.strictObject({
  kind: z.literal("by"),
  raw: RawText,
  start: CalendarPoint,
  sort: SortKey,
});

const AfterDate = z.strictObject({
  kind: z.literal("after"),
  raw: RawText,
  start: CalendarPoint,
  sort: SortKey,
});

const BetweenDate = z.strictObject({
  kind: z.literal("between"),
  raw: RawText,
  start: CalendarPoint,
  end: CalendarPoint,
  sort: SortKey,
}).refine(
  (d) => pointsInOrder(d.start, d.end),
  "End date must not precede start date.",
);

const FromToDate = z.strictObject({
  kind: z.literal("from_to"),
  raw: RawText,
  start: CalendarPoint,
  end: CalendarPoint.optional(),
  sort: SortKey,
}).refine(
  (d) => !d.end || pointsInOrder(d.start, d.end),
  "End date must not precede start date.",
);

const PhraseDate = z.strictObject({
  kind: z.literal("phrase"),
  raw: RawText,
  sort: SortKey.optional(),
});

/**
 * Discriminated union of genealogical dates. Each variant holds only the
 * calendar points valid for its kind, so illegal date shapes are unrepresentable.
 */
export const GenealogyDate = z.discriminatedUnion("kind", [
  ExactDate,
  AboutDate,
  BeforeDate,
  ByDate,
  AfterDate,
  BetweenDate,
  FromToDate,
  PhraseDate,
]);
export type GenealogyDate = z.infer<typeof GenealogyDate>;

type SingleKind = "about" | "before" | "by" | "after" | "from_to";
type RangeKind = "between" | "from_to";

const SINGLE_DATE_PATTERNS: readonly (readonly [RegExp, SingleKind])[] = [
  [/^(?:about|abt|circa|ca|c)\.? ?(.+)$/, "about"],
  [/^(?:before|bef)\.? (.+)$/, "before"],
  [/^by\.? (.+)$/, "by"],
  [/^(?:after|aft)\.? (.+)$/, "after"],
  [/^from (.+)$/, "from_to"],
];

const RANGE_DATE_PATTERNS: readonly (readonly [RegExp, RangeKind])[] = [
  [/^(?:between|bet)\.? (.+) (?:and|&) (.+)$/, "between"],
  [/^(?:from )?(.+) to (.+)$/, "from_to"],
  [/^(.+) - (.+)$/, "from_to"],
  [/^(\d{4})-(\d{4})$/, "from_to"],
  [/^(\d{1,2})-(\d{1,2} [a-z]+\.? \d{4})$/, "from_to"],
];

function makePoint(
  year: string,
  month?: number,
  day?: string,
): CalendarPoint | null {
  const yearNum = Number(year);
  let candidate: { year: number; month?: number; day?: number };
  if (month !== undefined && day !== undefined) {
    candidate = { year: yearNum, month, day: Number(day) };
  } else if (month !== undefined) {
    candidate = { year: yearNum, month };
  } else {
    candidate = { year: yearNum };
  }
  const parsed = CalendarPoint.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** One date with nothing before or after it, in lower case. */
function parsePoint(text: string): CalendarPoint | null {
  let m = /^(\d{4})(?:-(\d\d)(?:-(\d\d))?)?$/.exec(text);
  if (m) {
    const [, year, month, day] = m;
    // 1901-02 is February 1901 to a computer, and two years to a clerk.
    if (month && !day && Number(month) === Number(year.slice(2)) + 1) {
      return null;
    }
    return makePoint(year, month ? Number(month) : undefined, day);
  }
  m = /^(?:(\d{1,2})(?:st|nd|rd|th)? )?([a-z]+)\.?,? (\d{4})$/.exec(text);
  if (m) {
    const month = lookupMonth(m[2]);
    return month ? makePoint(m[3], month, m[1]) : null;
  }
  m = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(text);
  const month = m ? lookupMonth(m[1]) : undefined;
  return m && month ? makePoint(m[3], month, m[2]) : null;
}

/** Two dates, where the first may leave out what both share: "3-4 June 1880". */
function parsePointPair(
  first: string,
  last: string,
): [CalendarPoint, CalendarPoint] | null {
  const end = parsePoint(last);
  if (!end) return null;
  const direct = parsePoint(first);
  if (direct) return [direct, end];
  const words = last.split(" ");
  for (let i = 1; i < words.length; i++) {
    const start = parsePoint(`${first} ${words.slice(i).join(" ")}`);
    if (start) return [start, end];
  }
  return null;
}

/** Keeps the words of what can't be parsed, and a year hint to sort by if one is there. */
export function phraseDate(raw: string, sort?: string): GenealogyDate {
  return filled({
    kind: "phrase" as const,
    raw,
    sort: sort ?? YEAR_HINT_PATTERN.exec(raw)?.[0],
  });
}

function buildRangeDate(
  kind: RangeKind,
  raw: string,
  start: CalendarPoint,
  end: CalendarPoint,
): GenealogyDate {
  const sort = sortKeyOf(start);
  return kind === "between"
    ? { kind: "between", raw, start, end, sort }
    : { kind: "from_to", raw, start, end, sort };
}

function buildSingleDate(
  kind: SingleKind,
  raw: string,
  start: CalendarPoint,
): GenealogyDate {
  return { kind, raw, start, sort: sortKeyOf(start) };
}

/**
 * Parses what people write: "by 2 October 1952", "abt. 1845", "Nov 1863 to Jun
 * 1865". Returns null when the words cannot be parsed into a structured date
 * (such as "1913 or 1915").
 */
export function parseDate(raw: string): GenealogyDate | null {
  const text = raw.trim().replace(/\s+/g, " ").replace(/[–—]/g, "-")
    .toLowerCase();
  if (!text) return null;
  const exact = parsePoint(text);
  if (exact) {
    return { kind: "exact", raw, start: exact, sort: sortKeyOf(exact) };
  }
  for (const [pattern, kind] of RANGE_DATE_PATTERNS) {
    const m = pattern.exec(text);
    const pair = m && parsePointPair(m[1], m[2]);
    if (pair) {
      return pointsInOrder(pair[0], pair[1])
        ? buildRangeDate(kind, raw, pair[0], pair[1])
        : null;
    }
  }
  for (const [pattern, kind] of SINGLE_DATE_PATTERNS) {
    const m = pattern.exec(text);
    const start = m && parsePoint(m[1]);
    if (start) return buildSingleDate(kind, raw, start);
  }
  return null;
}

/**
 * For a site with its own date notation: what it wrote (`raw`), and the
 * normalized meaning (`means`). Marks `inferred: true` when an exact date
 * came from a site-specific format so GEDCOM output preserves `raw` as PHRASE.
 */
export function siteDate(
  raw: string,
  means: string,
): GenealogyDate | undefined {
  if (!raw.trim()) return undefined;
  const parsed = parseDate(means);
  if (!parsed) return parseDate(raw) ?? phraseDate(raw);
  if (parsed.kind === "exact" && parseDate(raw)?.kind !== "exact") {
    return { ...parsed, raw, inferred: true };
  }
  return { ...parsed, raw };
}

/**
 * Manual structured input accepted by `DateInput`: either a full `GenealogyDate`,
 * or a `phrase` object whose sort hint will be derived automatically.
 */
const ManualPhraseInput = z.strictObject({
  kind: z.literal("phrase"),
  raw: RawText,
  sort: SortKey.optional(),
});

/** For what a person or an agent writes. Words that aren't a date are refused. */
export const DateInput = z.union([
  z.string(),
  GenealogyDate,
  ManualPhraseInput,
]).transform((given, ctx): GenealogyDate | undefined => {
  const asPhrase = ManualPhraseInput.safeParse(given);
  if (asPhrase.success) {
    return phraseDate(asPhrase.data.raw, asPhrase.data.sort);
  }
  const asDate = GenealogyDate.safeParse(given);
  if (asDate.success) return asDate.data;
  const raw = z.string().safeParse(given);
  if (!raw.success) {
    ctx.addIssue({
      code: "custom",
      message:
        'That date object isn\'t valid. Give the words alone, or {"raw":"...","kind":"phrase"} to keep them as they are.',
    });
    return z.NEVER;
  }
  if (!raw.data.trim()) return undefined;
  const parsed = parseDate(raw.data);
  if (parsed) return parsed;
  ctx.addIssue({
    code: "custom",
    message:
      `"${raw.data}" can't be read as a date. Write it like 1892, December 1958, 27 April 1912, 1912-04-27, about 1820, by 2 October 1952, after 1910, between 1840 and 1845, or Nov 1863 to Jun 1865. If the record is less certain than that, keep its words: {"raw":${
        JSON.stringify(raw.data)
      },"kind":"phrase"}.`,
  });
  return z.NEVER;
});

function samePoint(a: CalendarPoint, b: CalendarPoint): boolean {
  return sortKeyOf(a) === sortKeyOf(b);
}

/** Whether two parsed dates mean the same thing, however they were written. */
export function sameDate(a?: GenealogyDate, b?: GenealogyDate): boolean {
  if (!a || !b) return a === b;
  if (a.raw === b.raw) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "phrase":
      return false;
    case "exact":
    case "about":
    case "before":
    case "by":
    case "after":
      return b.kind === a.kind && samePoint(a.start, b.start);
    case "between":
      return b.kind === "between" && samePoint(a.start, b.start) &&
        samePoint(a.end, b.end);
    case "from_to":
      return b.kind === "from_to" && samePoint(a.start, b.start) &&
        (a.end && b.end ? samePoint(a.end, b.end) : a.end === b.end);
  }
}

/** Latest year referenced by a parsed date (end year for ranges, start year otherwise). */
export function latestYearOf(date: GenealogyDate): number | undefined {
  switch (date.kind) {
    case "between":
      return date.end.year;
    case "from_to":
      return (date.end ?? date.start).year;
    case "exact":
    case "about":
    case "before":
    case "by":
    case "after":
      return date.start.year;
    case "phrase":
      return date.sort ? Number(date.sort.slice(0, 4)) : undefined;
  }
}

export type GedcomDate = { date: string; phrase?: string };

function formatGedcomPoint(point: CalendarPoint): string {
  const parts: string[] = [];
  if ("day" in point) parts.push(String(point.day));
  if ("month" in point) parts.push(GEDCOM_MONTHS[point.month - 1]);
  parts.push(String(point.year));
  return parts.join(" ");
}

/**
 * Formats a parsed `GenealogyDate` into a GEDCOM 7 DATE payload + optional PHRASE.
 * Never re-parses `raw`; relies purely on the parsed discriminated union.
 */
export function toGedcomDate(date: GenealogyDate): GedcomDate {
  switch (date.kind) {
    case "exact": {
      const formatted = formatGedcomPoint(date.start);
      return date.inferred
        ? { date: formatted, phrase: date.raw }
        : { date: formatted };
    }
    case "about":
      return { date: `ABT ${formatGedcomPoint(date.start)}`, phrase: date.raw };
    case "before":
    case "by":
      return { date: `BEF ${formatGedcomPoint(date.start)}`, phrase: date.raw };
    case "after":
      return { date: `AFT ${formatGedcomPoint(date.start)}`, phrase: date.raw };
    case "between":
      return {
        date: `BET ${formatGedcomPoint(date.start)} AND ${
          formatGedcomPoint(date.end)
        }`,
        phrase: date.raw,
      };
    case "from_to":
      return {
        date: date.end
          ? `FROM ${formatGedcomPoint(date.start)} TO ${
            formatGedcomPoint(date.end)
          }`
          : `FROM ${formatGedcomPoint(date.start)}`,
        phrase: date.raw,
      };
    case "phrase":
      return { date: "", phrase: date.raw };
  }
}
