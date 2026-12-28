import { z } from "npm:zod@4";
import {
  decodeStoredDate,
  decodeStoredPlace,
} from "../../../../_shared/storage.ts";
import {
  type Context,
  getJson,
  keepAttributes,
} from "../../../../_shared/runtime.ts";
import {
  API,
  asking,
  downloadFiles,
  downloadResources,
  fetchScan,
  search,
  searchResources,
  siteMethods,
  sleep,
} from "../../../../_shared/site.ts";
import { distance } from "../../../../_shared/names.ts";
import { STATES } from "../../../../_shared/states.ts";

const HOST = "https://1950census.archives.gov";
const PER_PAGE = 100;

const Search = z.object({
  name: z.string().min(2).describe(
    "Someone known to have died. A page counts when one line has every word, give or take a letter",
  ),
  state: z.string().toUpperCase().refine((s) => s in STATES, {
    message: "Give the two-letter code, such as MO.",
  }),
  county: z.string().optional().describe(
    "Such as Greene. A big city is separate from the rest of its county: Chicago, Cook",
  ),
  district: z.string().regex(/^\d+[A-Z]?-\d+[A-Z]?$/).optional().describe(
    "Enumeration district, such as 28-4, if you know the address",
  ),
  ...asking,
  limit: z.number().int().min(1).max(1000).default(500).describe(
    "How many of the site's matches to look through",
  ),
});
const GetPage = z.object({
  id: z.string().regex(/^\d+-[A-Za-z_]+-\d+-\d+$/).describe(
    "A result's ID, as search gives it",
  ),
  by: z.string(),
});

const Line = z.object({ row: z.number().nullish(), name: z.string() });
const Answer = z.object({
  total: z.number(),
  results: z.array(z.object({
    state: z.string(),
    county: z.string(),
    ed: z.string(),
    image: z.string(),
    // Read by software, then corrected by volunteers. Either may be right.
    names: z.array(Line).nullish(),
    transcribe: z.array(Line).nullish(),
  })),
});
/** One 1950 U.S. Census schedule result returned by the NARA API. */
export type CensusPage = z.infer<typeof Answer>["results"][number];

const words = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];

function maxEditDistance(length: number): number {
  if (length < 4) return 0;
  if (length < 7) return 1;
  return 2;
}

const alike = (a: string, b: string) =>
  distance(a, b) <= maxEditDistance(a.length);

/**
 * Lines naming the person. The site returns a page when any one word matches
 * anywhere on it, so "John Smith" brings back every John and every Smith.
 */
export function linesFor(name: string, page: CensusPage): string[] {
  const wanted = words(name);
  const lines = [...page.transcribe ?? [], ...page.names ?? []].filter((l) => {
    const there = words(l.name);
    return wanted.every((w) => there.some((t) => alike(w, t)));
  });
  return [
    ...new Set(lines.map((l) => `${l.name.trim()}, line ${l.row ?? "?"}`)),
  ];
}

const imageUrl = (id: string) => {
  const [roll, state, reel] = id.split("-");
  const folder = `1950census/${roll}-${state}/${roll}-${state}-${reel}`;
  return `${HOST}/iiif/2/${
    encodeURIComponent(`${folder}/${id}.jpg`)
  }/full/full/0/default.jpg`;
};

/** Behavior definition for searching and downloading 1950 U.S. Census schedules. */
export const behavior = {
  type: "@josh/genealogy/archives/census-1950",
  version: "2026.12.27.2",
  description:
    "Search the 1950 United States census at the National Archives and save its pages.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: { ...searchResources, ...downloadResources },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search: {
      kind: "update",
      description:
        "Search names on census pages. They were read by software, so no match doesn't mean not there",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const { name, state, county, district } = args;
        const buildSearchUrl = (over: Record<string, string>) => {
          const url = new URL(`${HOST}/api/search`);
          const query = { state, county, ed: district, name, ...over };
          for (const [key, value] of Object.entries(query)) {
            if (value) url.searchParams.set(key, value);
          }
          return url;
        };
        const ask = async (over: Record<string, string>) =>
          Answer.parse(await getJson(buildSearchUrl(over), context.signal));
        return search(
          context,
          args,
          {
            text: name,
            place: [county, STATES[state]].filter(Boolean).join(", "),
            from: 1950,
            to: 1950,
            district,
          },
          buildSearchUrl({}),
          async () => {
            const pages: CensusPage[] = [];
            let total = 0;
            for (let page = 1; pages.length < args.limit; page++) {
              const next = await ask({
                page: String(page),
                size: String(PER_PAGE),
              });
              total = next.total;
              pages.push(...next.results);
              if (next.results.length === 0 || pages.length >= total) break;
              // Its robots.txt asks for a second between requests.
              await sleep(1000, context.signal);
            }
            if (total === 0 && county) {
              // A county it doesn't know also gives nothing. Any name will do.
              const known = await ask({ name: "Smith", ed: "" });
              if (known.total === 0) {
                throw new Error(
                  `The site has nobody at all in ${county}, ${state}, so that is probably not its name for the county. A big city is listed as "Chicago, Cook".`,
                );
              }
            }
            const hits = pages.flatMap((p) => {
              const lines = linesFor(name, p);
              const id = p.image.split("/").at(-1)!.replace(/\.jpg$/, "");
              return lines.length === 0 ? [] : [{
                id,
                title: `${lines[0]}: ${p.county}, ${p.state}`,
                url: imageUrl(id),
                date: decodeStoredDate("1950"),
                place: decodeStoredPlace(
                  `${p.county}, ${STATES[state] ?? p.state}`,
                ),
                preview: [`District ${p.ed}`, ...lines].join(" | "),
              }];
            });
            // Pages it matched on one word only aren't results.
            const seen = pages.length >= total;
            return { total: seen ? hits.length : total, hits };
          },
          API,
        );
      },
    },
    download: {
      kind: "update",
      description: "Save one census page, full size",
      arguments: GetPage,
      execute: (args: z.infer<typeof GetPage>, context: Context) =>
        fetchScan(
          context,
          args,
          { url: imageUrl(args.id), title: `1950 census, ${args.id}` },
        ),
    },
  },
};
