import { z } from "npm:zod@4";
import { decodeStoredDate } from "../../../../_shared/storage.ts";
import {
  type Context,
  getJson,
  keepAttributes,
} from "../../../../_shared/runtime.ts";
import {
  API,
  asking,
  search,
  searchResources,
  siteMethods,
} from "../../../../_shared/site.ts";

const Search = z.object({
  text: z.string().describe(
    "Internet Archive query, e.g. title:(washington county missouri) AND mediatype:texts",
  ),
  ...asking,
  limit: z.number().int().min(1).max(100).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const SearchInside = z.object({
  item: z.string().describe("Internet Archive identifier"),
  text: z.string().min(2),
  by: z.string().describe("Who is searching"),
  question: z.string().optional().describe("The question this is for"),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});

const Items = z.object({
  response: z.object({
    numFound: z.number(),
    docs: z.array(z.object({
      identifier: z.string(),
      title: z.union([z.string(), z.array(z.string())]).optional(),
      year: z.union([z.string(), z.number()]).optional(),
    })),
  }),
});
const Metadata = z.object({
  server: z.string().optional(),
  dir: z.string().optional(),
  files: z.array(z.object({ name: z.string() })).default([]),
});
const Matches = z.object({
  matches: z.array(z.object({
    text: z.string(),
    par: z.array(z.object({ page: z.number() })).optional(),
  })),
});

/** Behavior definition for searching Archive.org items and full text. */
export const behavior = {
  type: "@josh/genealogy/archives/archive-org",
  version: "2026.12.27.2",
  description:
    "Find books, films and county histories on archive.org, and search their text.",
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
      description: "Search for items",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const url = new URL("https://archive.org/advancedsearch.php");
        url.searchParams.set("q", args.text);
        for (const field of ["identifier", "title", "year"]) {
          url.searchParams.append("fl[]", field);
        }
        url.searchParams.set("rows", String(args.limit));
        url.searchParams.set("output", "json");
        return search(context, args, { text: args.text }, url, async () => {
          const { response } = Items.parse(await getJson(url, context.signal));
          return {
            total: response.numFound,
            hits: response.docs.map((d) => ({
              id: d.identifier,
              title: Array.isArray(d.title)
                ? d.title.join("; ")
                : (d.title ?? d.identifier),
              url: `https://archive.org/details/${d.identifier}`,
              preview: String(d.year ?? ""),
              date: decodeStoredDate(String(d.year ?? "")),
            })),
          };
        }, API);
      },
    },
    search_inside: {
      kind: "update",
      description:
        "Search one item's text. Printed text only: handwriting is rarely indexed",
      arguments: SearchInside,
      execute: (args: z.infer<typeof SearchInside>, context: Context) => {
        const { item, text } = args;
        const details = `https://archive.org/details/${item}`;
        const query = `?q=${encodeURIComponent(text)}`;
        return search(
          context,
          args,
          { text, item },
          new URL(details + query),
          async () => {
            const { server, dir, files } = Metadata.parse(
              await getJson(
                new URL(
                  `https://archive.org/metadata/${encodeURIComponent(item)}`,
                ),
                context.signal,
              ),
            );
            const words = files.find((f) => f.name.endsWith("_djvu.xml"));
            if (!server || !dir || !words) {
              throw new Error(`${item} has no searchable text.`);
            }
            const url = new URL(`https://${server}/fulltext/inside.php`);
            url.searchParams.set("item_id", item);
            url.searchParams.set("doc", words.name.replace(/_djvu\.xml$/, ""));
            url.searchParams.set("path", dir);
            url.searchParams.set("q", text);
            const { matches } = Matches.parse(
              await getJson(url, context.signal),
            );
            return {
              total: matches.length,
              hits: matches.map((m, i) => {
                const leaf = m.par?.[0]?.page;
                return {
                  id: `${item}/${leaf ?? "?"}/${i}`,
                  title: leaf === undefined ? item : `${item}, leaf ${leaf}`,
                  url: details +
                    (leaf === undefined ? "" : `/page/n${leaf}`) + query,
                  preview: m.text,
                };
              }),
            };
          },
          API,
        );
      },
    },
  },
};
