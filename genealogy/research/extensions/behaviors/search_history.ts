// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../_shared/runtime.ts";
import { readDeskSettings } from "../../../_shared/desk_settings.ts";
import { loadSearches, pastSearches } from "../../../_shared/history.ts";
import { SavedSearch } from "../../../_shared/saved_search.ts";
import { Year } from "../../../_shared/site.ts";
import {
  resolveSites,
  searchableSites,
} from "../../../_shared/site_registry.ts";

const Find = z.object({
  name: z.string().min(2).describe("Surname, or given name and surname"),
  spellings: z.array(z.string()).default([]).describe(
    "Other spellings. Ones that sound alike are found anyway",
  ),
  place: z.string().optional(),
  from: Year.optional(),
  to: Year.optional(),
});
const Tried = z.object({
  site: z.string(),
  status: SavedSearch.shape.status,
  fields: SavedSearch.shape.fields,
  at: z.string(),
  by: z.string(),
  results: z.number().nullable(),
  ours: z.number(),
  notOurs: z.number(),
  gaps: z.array(z.string()).describe("What it did not look at. Empty is good"),
  url: z.string(),
});
const Answer = Find.extend({
  answered: z.array(Tried).describe("Looked for exactly this, and finished"),
  partly: z.array(Tried).describe("Same name, but left something out"),
  similar: z.array(Tried).describe("Another spelling that sounds alike"),
  notTried: z.array(z.string()).describe("Sites with none of the above"),
  at: z.string(),
});

const Log = z.object({
  searches: z.array(
    SavedSearch.pick({
      fields: true,
      url: true,
      question: true,
      by: true,
      reason: true,
    }).extend({
      site: z.string().describe("e.g. fold3, or a library's catalog"),
      at: z.iso.datetime().describe("When it was run"),
      status: SavedSearch.shape.status.default("not_saved"),
      total: z.number().nullable().default(null),
    }),
  ).min(1),
});

/** Behavior definition for cross-site search history lookup and manual search logging. */
export const behavior = {
  type: "@josh/genealogy/search-history",
  version: "2026.12.24.1",
  description: "What have we already tried? Across every site and spelling.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.1",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    search: {
      description:
        "A search someone ran by hand, or before searches were saved",
      schema: SavedSearch,
      ...KEEP_EVERYTHING,
    },
    answer: {
      description: "What had been tried when someone asked",
      schema: Answer,
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
  },
  methods: {
    find: {
      kind: "update",
      description: "Ask before searching. Shows past searches and their gaps",
      arguments: Find,
      execute: async (args: z.infer<typeof Find>, context: Context) => {
        const [{ searches, verdicts }, deskSettings] = await Promise.all([
          loadSearches(context),
          readDeskSettings(context),
        ]);
        const places = searchableSites(resolveSites(deskSettings?.sites));
        const found = pastSearches(args, searches, verdicts);
        const same = found.filter((f) => f.spelling === "same");
        const sites = new Set(found.map((f) => f.site));
        return {
          dataHandles: [
            await context.writeResource(
              "answer",
              `answer-${
                slug(
                  [args.name, args.place, args.from, args.to].filter(Boolean)
                    .join(" "),
                )
              }`,
              {
                ...args,
                answered: same.filter((f) => f.gaps.length === 0),
                partly: same.filter((f) => f.gaps.length > 0),
                similar: found.filter((f) => f.spelling === "similar"),
                notTried: places.filter((s) => !sites.has(s)),
                at: now(),
              },
            ),
          ],
        };
      },
    },
    log: {
      kind: "update",
      description:
        "Write down searches run by hand or on a site we don't script",
      arguments: Log,
      execute: async (args: z.infer<typeof Log>, context: Context) => ({
        dataHandles: await Promise.all(
          args.searches.map((s) =>
            context.writeResource(
              "search",
              `search-${
                slug([s.site, ...Object.values(s.fields), s.at].join(" "))
              }`,
              { ...s, hits: [] },
            )
          ),
        ),
      }),
    },
  },
};
