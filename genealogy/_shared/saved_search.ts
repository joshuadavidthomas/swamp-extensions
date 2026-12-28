import { z } from "npm:zod@4";
import { StoredDate, StoredPlace } from "./storage.ts";

export const Hit = z.object({
  id: z.string().describe("The site's permanent ID for the page or record"),
  title: z.string(),
  url: z.string(),
  preview: z.string().default("").describe("Date, place or text shown with it"),
  date: StoredDate.optional().describe("When the site gives one by itself"),
  place: StoredPlace.optional(),
  isNew: z.boolean().describe("Not in the last search that returned results"),
});
export type Hit = z.infer<typeof Hit>;

export const SavedSearch = z.object({
  fields: z.record(z.string(), z.union([z.string(), z.number()])),
  url: z.string(),
  question: z.string().optional(),
  by: z.string(),
  at: z.string(),
  status: z.enum(["complete", "partial", "blocked", "failed", "not_saved"])
    .describe("not_saved: it was run, but nobody kept the results"),
  reason: z.string().optional().describe("Why it was not complete"),
  total: z.number().nullable().describe(
    "How many the site says it has, at least",
  ),
  hits: z.array(Hit),
});
export type SavedSearch = z.infer<typeof SavedSearch>;

/** A search logged manually or against an arbitrary web host, carrying its site name. */
export const ManualSavedSearch = SavedSearch.extend({
  site: z.string().describe("Set when it was logged by hand or on web-archive"),
});
export type ManualSavedSearch = z.infer<typeof ManualSavedSearch>;

export const FRESH_DAYS = 182;

/**
 * Reuse a finished search, or one that already saved as many as we want now. A
 * block or failure says nothing about the records.
 */
export function reusable(
  last: SavedSearch | null,
  at: Date,
  limit = Infinity,
): boolean {
  if (
    last?.status !== "complete" &&
    !(last?.status === "partial" && last.hits.length >= limit)
  ) return false;
  return at.getTime() - Date.parse(last.at) < FRESH_DAYS * 86_400_000;
}

/** What the page showed. A null total means the results never appeared. */
export const Page = z.object({
  total: z.number().nullable(),
  hits: z.array(Hit.omit({ isNew: true })),
  text: z.string().default(""),
});
export type Page = z.infer<typeof Page>;

/** What the site said, if it sent a sign-in page or a limit instead. */
export function blockIn(text: string): string | null {
  const words =
    /sign in|too many|rate limit|come back later|verify you are|captcha|just a moment|incident id|not a bot|human verification|you are human|security check|access (?:blocked|denied)|request rejected|refused with \d+/i
      .exec(text)?.[0];
  return words ? `The site said: ${words}` : null;
}

type SearchOutcome = Pick<SavedSearch, "status" | "reason" | "total" | "hits">;

export function judge(
  page: Page,
  last: SavedSearch | null,
): SearchOutcome {
  if (page.total === null) {
    const blocked = blockIn(page.text);
    return {
      status: blocked ? "blocked" : "failed",
      reason: blocked ?? (page.text.slice(0, 300) || "No results page came"),
      total: null,
      hits: last?.hits.map((h) => ({ ...h, isNew: false })) ?? [],
    };
  }
  const known = new Set(last?.hits.map((h) => h.id));
  const unique = [...new Map(page.hits.map((h) => [h.id, h])).values()];
  const complete = unique.length === page.total;
  const outcome: SearchOutcome = {
    status: complete ? "complete" : "partial",
    total: page.total,
    hits: unique.map((h) => ({ ...h, isNew: !known.has(h.id) })),
  };
  if (!complete) {
    outcome.reason = `Saved ${unique.length} of ${page.total} results`;
  }
  return outcome;
}
