import { z } from "npm:zod@4";
import { browse } from "./_lib/browse.ts";
import { type Context, KEEP_EVERYTHING, now, slug } from "./_lib/runtime.ts";
import { blockIn } from "./_lib/saved_search.ts";
import {
  asking,
  checkHold,
  download,
  downloadFiles,
  downloadResources,
  search,
  searchResources,
  siteMethods,
  upTo,
  visit,
  writeHold,
  Year,
} from "./_lib/site.ts";

const Search = z.object({
  text: z.string().min(2).describe("Words to find. Try spellings one by one"),
  place: z.string().optional().describe(
    'e.g. "Washington, Missouri". The site also returns similar places',
  ),
  from: Year.optional(),
  to: Year.optional(),
  ...asking,
  limit: upTo(100, 100),
});
const Ark = z.string().regex(
  /^3:1:[A-Z0-9-]+$/,
  "Expected an ID like 3:1:3QS7-…",
);
const Open = z.object({
  ark: Ark,
  again: z.boolean().default(false).describe("Open it even if it is saved"),
});
const GetPage = z.object({
  id: Ark.describe("The image's ark, as open_page takes it"),
  by: z.string(),
});

const PageText = z.object({
  ark: z.string(),
  url: z.string(),
  title: z.string(),
  image: z.string(),
  machineText: z.string().describe(
    "The site's automatic transcript. It finds pages; it is not a reading",
  ),
  at: z.string(),
});

const searchScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const count = () => page.evaluate(() => {
  const m = /Full-Text Search Results \\(([\\d,]+)\\)/.exec(document.body.innerText);
  return m ? Number(m[1].replaceAll(",", "")) : null;
});
await until(() => /Full-Text Search Results \\([\\d,]+\\)/.test(document.body.innerText));
await page.waitForTimeout(3000);
// The page can say 0 while it is still loading.
if ((await count()) === 0) await page.waitForTimeout(10000);
const result = {
  total: await count(),
  text: (await page.evaluate(() => document.body.innerText)).slice(0, 3000),
  hits: await page.evaluate(() =>
    [...document.querySelectorAll("main h2 a[href*='ark:']")].map((a) => {
      const id = /3:1:[A-Z0-9-]+/.exec(a.href)?.[0] ?? a.href;
      return { id, title: a.innerText.trim(), url: "https://www.familysearch.org/ark:/61903/" + id };
    })
  ),
};
return result;`;

const openScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const text = () => page.evaluate(() => document.body.innerText);
await until(() => /LEARN MORE/.test(document.body.innerText));
await page.waitForTimeout(2000);
const result = {
  text: await text(),
  image: await page.evaluate(() => document.querySelector("input[type=number]")?.value ?? ""),
};
return result;`;

const downloadScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const loaded = await until(() =>
  document.querySelector("button[data-testid=full-text-download]") &&
  /LEARN MORE/.test(document.body.innerText)
);
const title = await page.evaluate(() => document.title);
const text = () => page.evaluate(() => document.body.innerText);
if (!loaded) return { loaded, title, text: (await text()).slice(0, 3000) };
await page.waitForTimeout(2000);
await page.locator("button[data-testid=full-text-download]").first().click();
await until(() => /JPG Only/.test(document.body.innerText), 10);
const dialog = page.getByRole("dialog");
await dialog.getByText("JPG Only").first().click();
await dialog.getByRole("button", { name: "Download", exact: true }).click();
await page.waitForTimeout(4000);
return { loaded, title, text: (await text()).slice(-3000) };`;

export const behavior = {
  type: "@josh/genealogy/familysearch",
  version: "2026.12.23.5",
  description:
    "Search FamilySearch's full text and save page images, in your own signed-in browser.",
  globalArguments: z.object({}),
  resources: {
    ...searchResources,
    page: {
      description: "One page's title, image number and automatic transcript",
      schema: PageText,
      ...KEEP_EVERYTHING,
    },
    ...downloadResources,
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search_text: {
      kind: "update",
      description:
        "Search handwritten records. Returns the saved search when it finished in the last six months",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const { text, place, from, to } = args;
        const url = new URL(
          "https://www.familysearch.org/en/search/full-text/results",
        );
        url.searchParams.set("count", String(args.limit));
        url.searchParams.set("q.text", text);
        if (place) url.searchParams.set("q.recordPlace", place);
        if (from) url.searchParams.set("q.recordYear.from", String(from));
        if (to) url.searchParams.set("q.recordYear.to", String(to));
        return search(
          context,
          args,
          { text, place, from, to },
          url,
          () => browse(searchScript(url.href), context.signal),
        );
      },
    },
    open_page: {
      kind: "update",
      description: "Save a page's title, image number and automatic transcript",
      arguments: Open,
      execute: async (args: z.infer<typeof Open>, context: Context) => {
        const name = `page-${slug(args.ark)}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search");
        const url = `https://www.familysearch.org/ark:/61903/${args.ark}`;
        const { found, handles } = await visit(
          context,
          "search",
          () =>
            browse(openScript(`${url}?view=fullText&lang=en`), context.signal),
        );
        const { text, image } = z.object({
          text: z.string(),
          image: z.string(),
        }).parse(found);
        const body =
          /LEARN MORE\s+(?:Show Translation\s+)?([\s\S]+?)\s*(?:Feedback)?\s*$/
            .exec(text)?.[1];
        const title = /SKIP TO DETAILS PANEL\s+(.+)/.exec(text)?.[1];
        if (!body || !title) {
          const blocked = blockIn(text);
          if (blocked) {
            return {
              dataHandles: [
                ...handles,
                await writeHold(context, "search", blocked),
              ],
            };
          }
          throw new Error("The page did not show a transcript. Nothing saved.");
        }
        return {
          dataHandles: [
            ...handles,
            await context.writeResource("page", name, {
              ark: args.ark,
              url,
              title,
              image,
              machineText: body,
              at: now(),
            }),
          ],
        };
      },
    },
    download: {
      kind: "update",
      description: "Save one page image",
      arguments: GetPage,
      execute: (args: z.infer<typeof GetPage>, context: Context) => {
        const url = `https://www.familysearch.org/ark:/61903/${args.id}`;
        // Such as image - 2026-01-02T030405.678.jpg or 004818752_00452.jpg
        const named = /^image - \d{4}-\d{2}-\d{2}T|^\d{9}_\d{5}/;
        return download(
          context,
          args,
          url,
          downloadScript(`${url}?view=fullText&lang=en`),
          named,
        );
      },
    },
  },
};
