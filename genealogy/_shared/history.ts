import { readDeskSettings } from "./desk_settings.ts";
import type { Context, StoredRecord } from "./runtime.ts";
import { ManualSavedSearch, SavedSearch } from "./saved_search.ts";
import { resolveSites } from "./site_registry.ts";

const SOUNDEX_DIGITS = new Map<string, string>([
  ["B", "1"],
  ["F", "1"],
  ["P", "1"],
  ["V", "1"],
  ["C", "2"],
  ["G", "2"],
  ["J", "2"],
  ["K", "2"],
  ["Q", "2"],
  ["S", "2"],
  ["X", "2"],
  ["Z", "2"],
  ["D", "3"],
  ["T", "3"],
  ["L", "4"],
  ["M", "5"],
  ["N", "5"],
  ["R", "6"],
]);

/**
 * Soundex, the code census indexes use for names that sound alike. It ignores
 * vowels and doubled letters, so old spellings of a name usually share one.
 */
export function soundex(word: string): string {
  const letters = word.toUpperCase().normalize("NFKD").replace(/[^A-Z]/g, "");
  if (!letters) return "";
  let out = letters[0];
  let last = SOUNDEX_DIGITS.get(letters[0]) ?? "";
  for (const c of letters.slice(1)) {
    const digit = SOUNDEX_DIGITS.get(c) ?? "";
    if (digit && digit !== last) out += digit;
    // H and W don't separate two letters with the same code. Vowels do.
    if (c !== "H" && c !== "W") last = digit;
  }
  return out.padEnd(4, "0").slice(0, 4);
}

const words = (s: string | number | undefined): string[] =>
  String(s ?? "").toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g) ?? [];

export type Asked = {
  name: string;
  spellings: string[];
  place?: string;
  from?: number;
  to?: number;
};
export type Past = Pick<
  SavedSearch,
  "fields" | "status" | "total" | "hits" | "at" | "by" | "url" | "reason"
>;
export type Match = {
  /** "same" has the surname as asked. "similar" only sounds like it. */
  spelling: "same" | "similar";
  /** What was asked for that this search did not look at. */
  gaps: string[];
};

/** How far a past search answers "have we looked for this?" Null: it doesn't. */
export function compare(asked: Asked, past: Past): Match | null {
  const text = words(past.fields.text);
  const names = [asked.name, ...asked.spellings].map(words);
  const surnames = names.map((n) => n.at(-1) ?? "");
  const codes = surnames.map(soundex);
  const said = surnames.some((n) => text.includes(n));
  if (!said && !text.some((w) => !/\d/.test(w) && codes.includes(soundex(w)))) {
    return null;
  }

  const { text: _, place, from, to, item, ...others } = past.fields;
  const gaps: string[] = [];
  const extra = text.filter((w) =>
    !names.flat().includes(w) && !codes.includes(soundex(w))
  );
  if (extra.length > 0) gaps.push(`only with "${extra.join(" ")}"`);
  if (/"[^"]+\s[^"]+"/.test(String(past.fields.text))) {
    gaps.push("only that exact phrase");
  }
  // Whatever else a site can filter by also leaves something out.
  for (const [filter, value] of Object.entries(others)) {
    gaps.push(`only ${filter} ${value}`);
  }
  if (item) gaps.push(`only inside ${item}`);
  if (place) {
    const there = words(place);
    const here = words(asked.place);
    if (here.length > 0 && !here.some((w) => there.includes(w))) return null;
    if (!there.every((w) => here.includes(w))) gaps.push(`only ${place}`);
  }
  const start = Number(from ?? -Infinity);
  const end = Number(to ?? Infinity);
  if (start > (asked.to ?? Infinity) || end < (asked.from ?? -Infinity)) {
    return null;
  }
  if (start > (asked.from ?? -Infinity) || end < (asked.to ?? Infinity)) {
    gaps.push(`only ${from ?? "the start"} to ${to ?? "the end"}`);
  }
  return {
    spelling: said ? "same" : "similar",
    gaps: [...gaps, ...unfinished(past)],
  };
}

function unfinished({ status, hits, total, reason }: Past): string[] {
  switch (status) {
    case "complete":
      return [];
    case "partial":
      return [`saved ${hits.length} of ${total}`];
    case "not_saved":
      return ["results were not saved"];
    default:
      return [`${status}: ${reason ?? "no reason given"}`];
  }
}

/** True when a search actually completed (full or partial results, not failed/blocked). */
export const isCompletedSearchStatus = (
  status: SavedSearch["status"],
): boolean => status === "complete" || status === "partial";

/** Every saved search that touches this name, with what came of it. Newest first. */
export function pastSearches(
  asked: Asked,
  searches: StoredRecord[],
  verdicts: StoredRecord[],
) {
  const scopeOf = (d: StoredRecord) => d.modelName || d.modelType;
  const verdictOn = new Map(
    verdicts.map((
      v,
    ) => [`${scopeOf(v)} ${v.attributes.id}`, v.attributes.verdict]),
  );
  return searches.flatMap((stored) => {
    const manual = ManualSavedSearch.safeParse(stored.attributes);
    const past = manual.success
      ? manual.data
      : SavedSearch.parse(stored.attributes);
    const match = compare(asked, past);
    if (!match) return [];
    const scope = scopeOf(stored);
    const count = (verdict: string) =>
      past.hits.filter((h) => verdictOn.get(`${scope} ${h.id}`) === verdict)
        .length;
    return [{
      spelling: match.spelling,
      status: past.status,
      site: manual.success
        ? manual.data.site
        : (stored.modelName || stored.modelType.split("/").at(-1)!),
      fields: past.fields,
      at: past.at,
      by: past.by,
      results: past.total,
      ours: count("ours"),
      notOurs: count("not_ours"),
      gaps: match.gaps,
      url: past.url,
    }];
  }).sort((a, b) => b.at.localeCompare(a.at));
}

async function resources<G>(
  context: Context<G>,
  spec: string,
): Promise<StoredRecord[]> {
  const deskSettings = await readDeskSettings(context);
  const sites = resolveSites(deskSettings?.sites);
  const externalTypes = [
    ...new Set(
      Object.values(sites)
        .map((s) => s.modelType)
        .filter((t) => !t.startsWith("@josh/genealogy/")),
    ),
  ];
  const queries = [
    context.queryData(
      `modelType.startsWith("@josh/genealogy/") && specName == "${spec}" && dataType == "resource"`,
    ),
    ...externalTypes.map((modelType) =>
      context.queryData(
        `modelType == "${modelType}" && specName == "${spec}" && dataType == "resource"`,
      )
    ),
  ];
  const seen = new Set<string>();
  const out: StoredRecord[] = [];
  for (const batch of await Promise.all(queries)) {
    for (const item of batch) {
      const key = `${item.modelType}/${item.modelName}/${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export const savedSearches = <G>(context: Context<G>) =>
  resources(context, "search");

/** Every site's saved searches, and what was said about their results. */
export async function loadSearches<G>(context: Context<G>) {
  const [searches, verdicts] = await Promise.all([
    savedSearches(context),
    resources(context, "verdict"),
  ]);
  return { searches, verdicts };
}

/** Failed retries can still carry the previous results. */
export const completedSearch = (d: StoredRecord) =>
  d.attributes.status === "complete" || d.attributes.status === "partial";
