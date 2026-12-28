import { z } from "npm:zod@4";
import { browse } from "../../../../_shared/browse.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  now,
} from "../../../../_shared/runtime.ts";
import { blockIn } from "../../../../_shared/saved_search.ts";
import {
  asking,
  browserDownloadResources,
  checkHold,
  download,
  downloadFiles,
  search,
  searchResources,
  siteMethods,
  visit,
  writeHold,
} from "../../../../_shared/site.ts";

const Words = z.string().min(2).refine((s) => !/["(),!]/.test(s), {
  message: "Leave out quotes, brackets, commas and exclamation marks.",
});
/** The site's own labels. It has many more, spelled as each clerk wrote them. */
const War = z.enum([
  "US Revolutionary War",
  "War of 1812",
  "US Indian Wars",
  "Mexican-American War",
  "US Civil War",
  "Spanish-American War",
  "World War I",
  "World War II",
  "Korean War",
]);
/** Search argument schema for Fold3 military records. */
export const Search = z.object({
  name: Words.optional().describe(
    "Given name, then surname. Better than text for a person",
  ),
  text: Words.optional().describe(
    "Words that must all appear, such as a state, a regiment or a file number",
  ),
  war: War.optional().describe("Leaves out files the site has not labelled"),
  ...asking,
  limit: z.number().int().min(1).max(200).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).refine((s) => s.name || s.text, { message: "Give a name or text." });
const GetPage = z.object({
  id: z.string().regex(/^\d+$/).describe(
    "The number in an /image/ address. Files and index records have none",
  ),
  by: z.string(),
});

const Open = z.object({
  id: z.string().regex(/^\d+$/).describe("The number in a /file/ address"),
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});
const File = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  total: z.number().nullable().describe("How many images the site says it has"),
  images: z.array(z.string()).describe(
    "Give each to download. Fewer than the total means some weren't listed",
  ),
  truncated: z.boolean().describe(
    "True when scrolling stopped before all images could be confirmed",
  ),
  reason: z.string().optional().describe(
    "Why the listed images may be incomplete",
  ),
  info: z.string().describe("What the site says about the file"),
  at: z.string(),
});

const PER_PAGE = 50;
/** Build the Fold3 search URL for the given arguments and page number. */
export function address(
  { name, text, war }: Pick<z.infer<typeof Search>, "name" | "text" | "war">,
  offset = 0,
): string {
  const value = (s: string) => encodeURIComponent(s).replaceAll("%20", "+");
  const query = [
    name && `fieldedKeywords:!((texts:!(${value(name)}),type:full-name))`,
    war &&
    `filters:!((type:military.conflict,values:!((label:${value(war)},value:${
      value(war)
    }))))`,
    text && `keywords:${encodeURIComponent(`"${text}"`)}`,
    offset && `offset:${offset}`,
  ].filter(Boolean).join(",");
  return `https://www.fold3.com/search?docQuery=(${query})`;
}

const searchScript = (
  args: Parameters<typeof address>[0],
  limit: number,
) => `
const pages = ${
  JSON.stringify(
    Array.from(
      { length: Math.ceil(limit / PER_PAGE) },
      (_, i) => address(args, i * PER_PAGE),
    ),
  )
};
const read = () => page.evaluate(() => {
  const text = document.body.innerText;
  const m = /Showing [\\d,]+ - [\\d,]+ of ([\\d.,]+)(K|M)?/.exec(text);
  let total = null;
  if (m) {
    total = Number(m[1].replaceAll(",", "")) * ({ K: 1e3, M: 1e6 }[m[2]] ?? 1);
  } else if (/No more results found/.test(text)) {
    total = 0;
  }
  return {
    total,
    hits: [...document.querySelectorAll("[data-cy^=search-result-item-]")].flatMap((card) => {
      const link = [...card.querySelectorAll("a[href]")].find((a) => /\\/\\d+\\//.test(a.pathname + "/"));
      const match = /^\\/([a-z-]+)\\/(\\d+)/.exec(link?.pathname ?? "");
      if (!match) return [];
      const kind = match[1];
      const number = match[2];
      const lines = card.innerText.split("\\n").map((l) => l.trim()).filter(Boolean);
      const secret = lines.findIndex((l) => /Social Security Number/i.test(l));
      if (secret >= 0) lines.splice(secret, 2);
      return [{
        id: kind + "/" + number,
        title: lines[1] ?? lines[0],
        url: "https://www.fold3.com/" + kind + "/" + number + "/",
        preview: [lines[0], ...lines.slice(2)].filter((l) => l !== "+ Add tags").join(" | ").slice(0, 300),
      }];
    }),
    text: text.slice(0, 3000),
  };
});
let result = null;
for (const url of pages) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await until(() => /Showing \\d|No more results found/.test(document.body.innerText));
  const next = await read();
  if (!result) result = next;
  else {
    // A later page that never loaded means the search isn't finished.
    if (next.total === null) {
      result.total = null;
      result.text = next.text;
      break;
    }
    result.hits.push(...next.hits);
  }
  if (result.hits.length >= (result.total ?? 0)) break;
}
return result;`;

/** A long file lists more of its images as the strip of them is scrolled. */
export const fileScript = (id: string) => `
await page.goto(${
  JSON.stringify(`https://www.fold3.com/file/${id}`)
}, { waitUntil: "domcontentloaded" });
await until(() => /Total Images\\s+\\d/.test(document.body.innerText) && document.querySelector("img[src*='/reference/IMAGE/']"));
const seen = new Set();
const read = () => page.evaluate(() => {
  const thumbs = [...document.querySelectorAll("img[src*='/reference/IMAGE/']")];
  thumbs.at(-1)?.scrollIntoView();
  return thumbs.map((i) => /IMAGE\\/(\\d+)/.exec(i.src)?.[1]).filter(Boolean);
});
const text = await page.evaluate(() => document.body.innerText);
const said = /Total Images\\s+([\\d,]+)/.exec(text);
const total = said ? Number(said[1].replaceAll(",", "")) : null;
let unchangedPolls = 0;
let polls = 0;
for (; polls < 60 && unchangedPolls < 4; polls++) {
  const before = seen.size;
  for (const image of await read()) seen.add(image);
  if (total !== null && seen.size >= total) break;
  unchangedPolls = seen.size === before ? unchangedPolls + 1 : 0;
  await page.screenshot();
  await page.waitForTimeout(400);
}
const truncated = total === null || seen.size < total || polls >= 60;
let reason;
if (total === null) {
  reason = "Could not confirm total image count after " + polls + " scroll polls";
} else if (seen.size < total) {
  reason = "Loaded " + seen.size + " of " + total + " images before scrolling stopped";
} else if (polls >= 60) {
  reason = "Reached scroll poll limit (60)";
}
const from = text.search(/^Total Images/m);
const info = from < 0 ? "" : text.slice(from, from + 2000).split(/^(?:Contributions|Annotations|Report a)/m)[0];
return {
  title: await page.evaluate(() => document.title),
  total,
  images: [...seen],
  truncated,
  ...(reason ? { reason } : {}),
  info: info.split("\\n").map((l) => l.trim()).filter((l) => l && !/Social Security Number|^[\\d*]{3}-[\\d*]{2}-\\d{4}$/i.test(l)).join(" | "),
  text: text.slice(0, 3000),
};`;

const downloadScript = (url: string) => `
await page.goto(${
  JSON.stringify(`${url}?view=download`)
}, { waitUntil: "domcontentloaded" });
const loaded = await until(() => /Entire Page/.test(document.body.innerText));
const title = await page.evaluate(() => document.title);
const text = () => page.evaluate(() => document.body.innerText);
if (!loaded) return { loaded, title, text: (await text()).slice(0, 3000) };
// The page ignores a click that comes before it has finished starting up.
for (let i = 0; i < 3; i++) {
  await page.waitForTimeout(1500);
  const button = page.getByRole("button", { name: "Entire Page" }).first();
  if (await button.isVisible()) await button.click();
  // A page people have marked up asks first. We want the record as it was.
  const plain = page.getByRole("button", { name: "Download without Annotations" });
  if (await until(() => /select a download format|without annotations/i.test(document.body.innerText), 5)) {
    if (await plain.isVisible()) await plain.click();
    if (await until(() => /select a download format/i.test(document.body.innerText), 5)) break;
  }
}
const answers = await answersTo(
  () => page.getByRole("button", { name: "JPG", exact: true }).click(),
  "fold3.com",
);
return { loaded, title, text: (await text()).slice(0, 3000), answers };`;

/**
 * Files are named after the start of the page's title: "Example Ann - Page 1.jpg"
 * in a file, but "Company F - Example Ann.jpg" for a card on its own.
 */
export function namedAfter(file: string, title: string): boolean {
  const plain = (s: string) =>
    s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const name = plain(file.replace(/( \(\d+\))?\.\w+$/, ""));
  return name.length > 0 && plain(title).startsWith(name);
}

/** Behavior definition for searching Fold3 military records and downloading images. */
export const behavior = {
  type: "@josh/genealogy/archives/fold3",
  version: "2026.12.27.1",
  description:
    "Search Fold3's military records and save images, in your own signed-in browser.",
  globalArguments: z.object({}),
  resources: {
    ...searchResources,
    download: browserDownloadResources.download,
    file: {
      description: "What one file is, and the images in it",
      schema: File,
      ...KEEP_EVERYTHING,
    },
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search: {
      kind: "update",
      description:
        "Search military records. Returns the saved search when it is under six months old",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) =>
        search(
          context,
          args,
          { text: args.text, name: args.name, war: args.war },
          new URL(address(args)),
          () => browse(searchScript(args, args.limit), context.signal),
        ),
    },
    open_file: {
      kind: "update",
      description:
        "List the images in a service or pension file, to download one by one",
      arguments: Open,
      execute: async (args: z.infer<typeof Open>, context: Context) => {
        const name = `file-${args.id}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search");
        const { found, handles } = await visit(
          context,
          "search",
          () => browse(fileScript(args.id), context.signal),
        );
        const { text, ...file } = File.omit({ id: true, url: true, at: true })
          .extend({ text: z.string() }).parse(found);
        if (file.images.length === 0) {
          const blocked = blockIn(text);
          if (blocked) {
            return {
              dataHandles: [
                ...handles,
                await writeHold(context, "search", blocked),
              ],
            };
          }
          throw new Error(`File ${args.id} listed no images. Nothing saved.`);
        }
        const truncated = file.truncated || file.total === null ||
          file.images.length < file.total;
        const reason = truncated
          ? (file.reason ??
            (file.total === null
              ? "Could not confirm total image count"
              : `Loaded ${file.images.length} of ${file.total} images`))
          : undefined;
        const payload: z.infer<typeof File> = {
          id: args.id,
          url: `https://www.fold3.com/file/${args.id}`,
          ...file,
          truncated,
          at: now(),
        };
        if (reason) payload.reason = reason;
        return {
          dataHandles: [
            ...handles,
            await context.writeResource("file", name, payload),
          ],
        };
      },
    },
    download: {
      kind: "update",
      description: "Save one image",
      arguments: GetPage,
      execute: (args: z.infer<typeof GetPage>, context: Context) => {
        const url = `https://www.fold3.com/image/${args.id}`;
        return download(context, args, url, downloadScript(url), /./, {
          fits: namedAfter,
        });
      },
    },
  },
};
