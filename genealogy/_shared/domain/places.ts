import { z } from "npm:zod@4";
import { STATES } from "../states.ts";
import { filled } from "./raw.ts";

/**
 * A place as GEDCOM's PLAC has it: its parts from the smallest to the largest.
 * County, state and country are filled in only when the words say which is which.
 */
export const Place = z.object({
  raw: z.string().min(1).describe("The words exactly as they were given"),
  parts: z.array(z.string()).describe(
    "Smallest first. Empty: the words aren't one place",
  ),
  county: z.string().optional().describe("Such as Example County"),
  state: z.string().optional(),
  country: z.string().optional(),
});
export type Place = z.infer<typeof Place>;

export const US_COUNTRY = "United States";

/** On its own, each of these is as likely to be somewhere else. */
const AMBIGUOUS_SINGLE_PART_STATES: readonly string[] = [
  "Georgia",
  "New York",
  "Washington",
];

const RECOGNIZED_COUNTRIES: readonly string[] = [
  US_COUNTRY,
  "Austria",
  "Bavaria",
  "Belgium",
  "Canada",
  "Denmark",
  "England",
  "France",
  "Germany",
  "Ireland",
  "Italy",
  "Mexico",
  "Netherlands",
  "Norway",
  "Poland",
  "Prussia",
  "Russia",
  "Scotland",
  "Spain",
  "Sweden",
  "Switzerland",
  "Wales",
];

const US_COUNTRY_ALIASES: readonly string[] = [
  "usa",
  "u.s.a.",
  "united states of america",
];

const STATE_NAME_LOOKUP: ReadonlyMap<string, string> = new Map(
  Object.values(STATES).map((name) => [name.toLowerCase(), name]),
);

const COUNTRY_LOOKUP: ReadonlyMap<string, string> = new Map([
  ...RECOGNIZED_COUNTRIES.map((name): [string, string] => [
    name.toLowerCase(),
    name,
  ]),
  ...US_COUNTRY_ALIASES.map((alias): [string, string] => [alias, US_COUNTRY]),
]);

/** One county, and no "Sample or Example County" or "near Example County". */
const COUNTY_SUFFIX_PATTERN =
  /^(?!.*\b(?:or|and|near|probably|possibly|perhaps)\b)([\p{L}.' -]+) (County|Co\.|Parish)$/iu;

/** Null when the words are not one place, such as two with a semicolon between. */
export function parsePlace(raw: string): Place | null {
  // What is in brackets is a remark: "Virginia (now West Virginia)".
  const text = raw.replace(/\s*\([^()]*\)/g, "").replace(/\s+/g, " ").trim();
  if (text.includes(";") || !/\p{L}/u.test(text)) return null;
  const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
  const country = COUNTRY_LOOKUP.get(parts.at(-1)!.toLowerCase());
  const last = country ? parts.at(-2) : parts.at(-1);
  const state = !country || country === US_COUNTRY
    ? STATE_NAME_LOOKUP.get(last?.toLowerCase() ?? "")
    : undefined;
  const counties = parts.flatMap((p) => {
    const m = COUNTY_SUFFIX_PATTERN.exec(p);
    return m ? [m[2].toLowerCase() === "co." ? `${m[1]} County` : p] : [];
  });
  return filled({
    raw,
    parts,
    county: counties.length === 1 ? counties[0] : undefined,
    state: parts.length === 1 &&
        AMBIGUOUS_SINGLE_PART_STATES.includes(state ?? "")
      ? undefined
      : state,
    country,
  });
}

/** For what a person or an agent writes. */
export const PlaceInput = z.union([z.string(), Place]).transform(
  (given, ctx): Place | undefined => {
    const asPlace = Place.safeParse(given);
    if (asPlace.success) return filled(asPlace.data);
    const raw = z.string().parse(given);
    if (!raw.trim()) return undefined;
    const place = parsePlace(raw);
    if (place) return place;
    ctx.addIssue({
      code: "custom",
      message:
        `"${raw}" isn't one place. Give one, smallest part first, like "Exampleville, Example County, Kentucky". To keep the words as they are: {"raw":${
          JSON.stringify(raw)
        },"parts":[]}.`,
    });
    return z.NEVER;
  },
);

/** Only spaces and capitals may differ. A remark in brackets says something. */
export function samePlace(a?: Place, b?: Place): boolean {
  const plain = (p?: Place) => p?.raw.replace(/\s+/g, " ").trim().toLowerCase();
  return plain(a) === plain(b);
}
