// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import { readDate } from "../../../_shared/domain/dates.ts";
import {
  type Context,
  getJson,
  keepAttributes,
} from "../../../_shared/runtime.ts";
import {
  API,
  asking,
  search,
  searchResources,
  siteMethods,
  Year,
} from "../../../_shared/site.ts";

const Search = z.object({
  text: z.string().min(2),
  place: z.string().toLowerCase().optional().describe(
    "Full state name, e.g. missouri",
  ),
  from: Year.max(1963).optional(),
  to: Year.max(1963).optional(),
  ...asking,
  limit: z.number().int().min(1).max(100).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const Response = z.object({
  pagination: z.object({ of: z.number() }),
  results: z.array(z.object({
    title: z.string(),
    date: z.string(),
    id: z.string(),
    description: z.array(z.string()).optional(),
  })),
});

/** Behavior definition for searching Library of Congress Chronicling America newspapers. */
export const behavior = {
  type: "@josh/genealogy/loc-newspapers",
  version: "2026.12.27.2",
  description:
    "Search American newspapers to 1963 at the Library of Congress (Chronicling America).",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: searchResources,
  methods: {
    ...siteMethods,
    search: {
      kind: "update",
      description: "Search newspaper pages. Try old spellings one at a time",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const { text, place, from, to } = args;
        const url = new URL(
          "https://www.loc.gov/collections/chronicling-america/",
        );
        url.searchParams.set("q", text);
        url.searchParams.set("fo", "json");
        url.searchParams.set("at", "results,pagination");
        url.searchParams.set("c", String(args.limit));
        if (place) url.searchParams.set("fa", `location_state:${place}`);
        if (from || to) {
          url.searchParams.set("dates", `${from ?? 1700}/${to ?? 1963}`);
        }
        return search(
          context,
          args,
          { text, place, from, to },
          url,
          async () => {
            const { pagination, results } = Response.parse(
              await getJson(url, context.signal),
            );
            return {
              total: pagination.of,
              hits: results.map((r) => ({
                id: r.id,
                title: r.title,
                url: r.id.replace(/^http:/, "https:"),
                date: readDate(r.date),
                preview: `${r.date}. ${
                  (r.description?.[0] ?? "").slice(0, 400)
                }`,
              })),
            };
          },
          API,
        );
      },
    },
  },
};
