import { z } from "npm:zod@4";
import { type Context, KEEP_EVERYTHING, now, slug } from "./_lib/runtime.ts";
import { compare } from "./_lib/history.ts";
import { SavedSearch } from "./_lib/saved_search.ts";
import { Year } from "./_lib/site.ts";
import { SITES } from "./_lib/sites.ts";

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

export const behavior = {
  type: "@josh/genealogy/search-history",
  version: "2026.12.23.3",
  description: "What have we already tried? Across every site and spelling.",
  globalArguments: z.object({}),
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
        const load = (spec: string) =>
          context.queryData(
            `modelType.startsWith("@josh/genealogy/") && specName == "${spec}" && dataType == "resource"`,
          );
        const [searches, verdicts] = await Promise.all([
          load("search"),
          load("verdict"),
        ]);
        const verdictOn = new Map(
          verdicts.map((
            v,
          ) => [`${v.modelType} ${v.attributes.id}`, v.attributes.verdict]),
        );
        const found = searches.flatMap((stored) => {
          const past = SavedSearch.parse(stored.attributes);
          const match = compare(args, past);
          if (!match) return [];
          const count = (verdict: string) =>
            past.hits.filter((h) =>
              verdictOn.get(`${stored.modelType} ${h.id}`) === verdict
            ).length;
          return [{
            spelling: match.spelling,
            site: past.site ?? stored.modelType.split("/").at(-1)!,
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
                notTried: Object.keys(SITES).filter((s) => !sites.has(s)),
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
