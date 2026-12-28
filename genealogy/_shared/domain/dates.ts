import { z } from "npm:zod@4";
import { type JsonValue, JsonValueSchema } from "../runtime.ts";
import { filled, rawOf } from "./raw.ts";

/** As much of a date as is known: a year, a month in it, or a day. */
const Part = z.object({
  year: z.number().int().min(1000).max(9999),
  month: z.number().int().min(1).max(12).optional(),
  day: z.number().int().min(1).max(31).optional(),
});
type Part = z.infer<typeof Part>;

/** The kinds are GEDCOM 7's: ABT, BEF, AFT, BET … AND, FROM … TO. */
const Kind = z.enum([
  "exact",
  "about",
  "before", // no later than this, as BEF means. "By" is one too
  "after", // no earlier than this, as AFT means
  "between", // one unknown moment between the two
  "from_to", // it lasted from one to the other, or from the one on
  "phrase", // only words: GEDCOM's empty DATE with a PHRASE
]);

export const GenealogyDate = z.object({
  raw: z.string().min(1).describe("The words exactly as they were given"),
  kind: Kind,
  start: Part.optional().describe("The date itself, or the first of two"),
  end: Part.optional(),
  sort: z.string().regex(/^\d{4}(-\d\d){0,2}$/).optional().describe(
    "Where it goes on a timeline: YYYY, YYYY-MM or YYYY-MM-DD. For a phrase it is only a hint, like GEDCOM's SDATE",
  ),
});
export type GenealogyDate = z.infer<typeof GenealogyDate>;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

function monthOf(word: string): number | undefined {
  if (word.length < 3) return undefined;
  const index = MONTHS.findIndex((m) => m.startsWith(word));
  return index >= 0 ? index + 1 : undefined;
}

const pad = (n: number, to = 2) => String(n).padStart(to, "0");

function sortOf({ year, month, day }: Part): string {
  const parts = [pad(year, 4)];
  if (month) parts.push(pad(month));
  if (day) parts.push(pad(day));
  return parts.join("-");
}

/** Whether the calendar has it. No 31 June, and no day without its month. */
function isReal({ year, month, day }: Part): boolean {
  if (!day) return true;
  if (!month) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
const part = (year: string, month?: number, day?: string): Part | null => {
  const read = Part.safeParse(
    filled({ year: Number(year), month, day: day ? Number(day) : undefined }),
  );
  return read.success && isReal(read.data) ? read.data : null;
};

/** One date with nothing before or after it, in lower case. */
function readPart(text: string): Part | null {
  let m = /^(\d{4})(?:-(\d\d)(?:-(\d\d))?)?$/.exec(text);
  if (m) {
    const [, year, month, day] = m;
    // 1901-02 is February 1901 to a computer, and two years to a clerk.
    if (month && !day && Number(month) === Number(year.slice(2)) + 1) {
      return null;
    }
    return part(year, month ? Number(month) : undefined, day);
  }
  m = /^(?:(\d{1,2})(?:st|nd|rd|th)? )?([a-z]+)\.?,? (\d{4})$/.exec(text);
  if (m) {
    const month = monthOf(m[2]);
    return month ? part(m[3], month, m[1]) : null;
  }
  m = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(text);
  const month = m && monthOf(m[1]);
  return month ? part(m![3], month, m![2]) : null;
}

/** Two dates, where the first may leave out what both share: "3-4 June 1880". */
function readPair(first: string, last: string): [Part, Part] | null {
  const end = readPart(last);
  if (!end) return null;
  const direct = readPart(first);
  if (direct) return [direct, end];
  const words = last.split(" ");
  for (let i = 1; i < words.length; i++) {
    const start = readPart(`${first} ${words.slice(i).join(" ")}`);
    if (start) return [start, end];
  }
  return null;
}

/** Backwards only if it is so as far as both of them say. */
function inOrder(start: Part, end: Part): boolean {
  const a = sortOf(start);
  const b = sortOf(end);
  const known = Math.min(a.length, b.length);
  return a.slice(0, known) <= b.slice(0, known);
}

const ONE: [RegExp, GenealogyDate["kind"]][] = [
  [/^(?:about|abt|circa|ca|c)\.? ?(.+)$/, "about"],
  [/^(?:before|bef|by)\.? (.+)$/, "before"],
  [/^(?:after|aft)\.? (.+)$/, "after"],
  [/^from (.+)$/, "from_to"],
];
const TWO: [RegExp, GenealogyDate["kind"]][] = [
  [/^(?:between|bet)\.? (.+) (?:and|&) (.+)$/, "between"],
  [/^(?:from )?(.+) to (.+)$/, "from_to"],
  [/^(.+) - (.+)$/, "from_to"],
  [/^(\d{4})-(\d{4})$/, "from_to"],
  [/^(\d{1,2})-(\d{1,2} [a-z]+\.? \d{4})$/, "from_to"],
];

/**
 * Reads what people write: "by 2 October 1952", "abt. 1845", "Nov 1863 to Jun
 * 1865". Null when the words say less, or something else, than a date can hold,
 * such as "1913 or 1915". Making those exact would be a guess.
 */
export function parseDate(raw: string): GenealogyDate | null {
  const text = raw.trim().replace(/\s+/g, " ").replace(/[–—]/g, "-")
    .toLowerCase();
  const made = (
    kind: GenealogyDate["kind"],
    start: Part,
    end?: Part,
  ): GenealogyDate => filled({ raw, kind, start, end, sort: sortOf(start) });
  const exact = readPart(text);
  if (exact) return made("exact", exact);
  for (const [pattern, kind] of TWO) {
    const m = pattern.exec(text);
    const pair = m && readPair(m[1], m[2]);
    if (pair) return inOrder(...pair) ? made(kind, ...pair) : null;
  }
  for (const [pattern, kind] of ONE) {
    const m = pattern.exec(text);
    const start = m && readPart(m[1]);
    if (start) return made(kind, start);
  }
  return null;
}

/** Keeps the words of what can't be read, and a year to sort by if one is there. */
const phrase = (raw: string, sort?: string): GenealogyDate =>
  filled({
    raw,
    kind: "phrase",
    sort: sort ??
      /(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/.exec(raw)?.[0],
  });

/** An object somebody filled in, with its sort worked out. Null if it can't be. */
function check(given: GenealogyDate): GenealogyDate | null {
  const { raw, kind, start, end, sort } = given;
  if (kind === "phrase") return start || end ? null : phrase(raw, sort);
  const two = kind === "between" || kind === "from_to";
  if (!start || !isReal(start) || (end && !isReal(end))) return null;
  if (end && (!two || !inOrder(start, end))) return null;
  if (!end && kind === "between") return null;
  return filled({ raw, kind, start, end, sort: sortOf(start) });
}

/**
 * Whatever is saved, or whatever a site said. Never fails: words it can't read
 * come back as a phrase. Undefined when there is nothing.
 */
export function readDate(
  stored: JsonValue | undefined,
): GenealogyDate | undefined {
  const given = GenealogyDate.safeParse(stored);
  if (given.success) return check(given.data) ?? phrase(given.data.raw);
  const raw = rawOf(stored);
  return raw.trim() ? parseDate(raw) ?? phrase(raw) : undefined;
}

/** For a site with a way of its own to write dates: what it wrote, and what that means. */
export const siteDate = (
  raw: string,
  means: string,
): GenealogyDate | undefined => {
  const date = parseDate(means);
  return date && raw.trim() ? { ...date, raw } : readDate(raw);
};

/** For reading what is saved, and for what our sites bring in. */
export const StoredDate = JsonValueSchema.optional().transform(readDate);

/** For what a person or an agent writes. Words that aren't a date are refused. */
export const DateInput = z.union([z.string(), GenealogyDate]).transform(
  (given, ctx): GenealogyDate | undefined => {
    const asDate = GenealogyDate.safeParse(given);
    if (asDate.success) {
      const date = check(asDate.data);
      if (date) return date;
      ctx.addIssue({
        code: "custom",
        message:
          `The date given for "${asDate.data.raw}" isn't a real one. Give the words alone, or "kind":"phrase" to keep them as they are.`,
      });
      return z.NEVER;
    }
    const raw = z.string().parse(given);
    if (!raw.trim()) return undefined;
    const date = parseDate(raw);
    if (date) return date;
    ctx.addIssue({
      code: "custom",
      message:
        `"${raw}" can't be read as a date. Write it like 1892, December 1958, 27 April 1912, 1912-04-27, about 1820, by 2 October 1952, after 1910, between 1840 and 1845, or Nov 1863 to Jun 1865. If the record is less certain than that, keep its words: {"raw":${
          JSON.stringify(raw)
        },"kind":"phrase"}.`,
    });
    return z.NEVER;
  },
);

/** "By" that day may be the day itself, which "before" doesn't say. */
const by = ({ raw }: GenealogyDate) => /^\s*by\b/i.test(raw);
/** Whether two say the same, however they are written. */
export function sameDate(a?: GenealogyDate, b?: GenealogyDate): boolean {
  if (!a || !b) return a === b;
  if (a.raw === b.raw) return true;
  const said = ({ kind, start, end }: GenealogyDate) =>
    [kind, start ? sortOf(start) : "", end ? sortOf(end) : ""].join("|");
  return a.kind !== "phrase" && said(a) === said(b) && by(a) === by(b);
}

export type GedcomDate = { date: string; phrase?: string };

/**
 * A DATE payload for GEDCOM 7, and the PHRASE to put under it. The words go
 * along with everything but a plain date, so "by" is never lost to BEF.
 */
export function toGedcomDate(
  date: GenealogyDate,
): GedcomDate {
  const say = ({ year, month, day }: Part) =>
    [day, month && MONTHS[month - 1].slice(0, 3).toUpperCase(), year]
      .filter(Boolean).join(" ");
  const { raw, kind } = date;
  const start = date.start ? say(date.start) : "";
  const end = date.end ? say(date.end) : "";
  const words = {
    exact: start,
    about: `ABT ${start}`,
    before: `BEF ${start}`,
    after: `AFT ${start}`,
    between: `BET ${start} AND ${end}`,
    from_to: end ? `FROM ${start} TO ${end}` : `FROM ${start}`,
    phrase: "",
  } satisfies Record<GenealogyDate["kind"], string>;
  return kind === "exact" && parseDate(raw)?.kind === "exact"
    ? { date: words.exact }
    : { date: words[kind], phrase: raw };
}
