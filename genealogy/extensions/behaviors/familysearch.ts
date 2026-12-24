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
const OpenImage = z.object({
  ark: Ark.describe("Any image in the same film or book"),
  image: z.number().int().min(1).describe("The image to go to, by number"),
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
// It says 0 for the several seconds it takes to load. A search that really found
// nothing says so in words.
await until(() =>
  document.querySelector("main h2 a[href*='ark:']") ||
  /No Results Found/i.test(document.body.innerText)
);
await page.waitForTimeout(500);
const total = await count();
const empty = await page.evaluate(() => /No Results Found/i.test(document.body.innerText));
const result = {
  total: total === 0 && !empty ? null : total,
  text: (await page.evaluate(() => document.body.innerText)).slice(0, 3000),
  hits: await page.evaluate(() =>
    [...document.querySelectorAll("main h2 a[href*='ark:']")].map((a) => {
      const id = /3:1:[A-Z0-9-]+/.exec(a.href)?.[0] ?? a.href;
      return { id, title: a.innerText.trim(), url: "https://www.familysearch.org/ark:/61903/" + id };
    })
  ),
};
return result;`;

/**
 * `words(not)` waits for the transcript, which loads just after the page. A page
 * with no writing never gets one, so it gives up after a few seconds.
 */
const WORDS = `
const words = async (not = "") => {
  for (let i = 0; i < 10; i++) {
    await page.screenshot();
    const found = await page.evaluate(() => {
      const all = document.body.innerText;
      const at = all.indexOf("LEARN MORE");
      if (at < 0) return "";
      return all.slice(at + 10).replace(/Show Translation|Feedback/g, "").trim();
    });
    if (found && found !== not) return found;
    await page.waitForTimeout(400);
  }
  return "";
};`;

/** With `image`, go on from there to that image of the same film. */
const openScript = (url: string, image?: number) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const text = () => page.evaluate(() => document.body.innerText);
await until(() => /LEARN MORE/.test(document.body.innerText));
${WORDS}
const before = await words();
const image = ${image ?? null};
const box = page.locator("input[type=number]").first();
if (image !== null && /LEARN MORE/.test(await text())) {
  const most = Number(await box.getAttribute("max"));
  if (image > most) throw new Error("This film has only " + most + " images.");
  if (await box.inputValue() !== String(image)) {
    const from = page.url();
    await box.fill(String(image));
    await box.press("Enter");
    for (let i = 0; i < 20 && page.url() === from; i++) await page.waitForTimeout(500);
    if (page.url() === from) throw new Error("The site didn't go to image " + image + ".");
    // The old page's words can stay up for a moment.
    await words(before);
  }
}
await page.waitForTimeout(300);
const result = {
  ark: /3:1:[A-Z0-9-]+/.exec(page.url())?.[0] ?? "",
  text: await text(),
  image: await page.evaluate(() => document.querySelector("input[type=number]")?.value ?? ""),
};
return result;`;

/**
 * Its firewall is quick to shut out an account that downloads fast, so leave
 * five minutes between them. That is twelve an hour at most.
 */
const DOWNLOAD_GAP = 5;

const downloadScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const loaded = await until(() =>
  document.querySelector("button[data-testid=full-text-download]") &&
  /LEARN MORE/.test(document.body.innerText)
);
const title = await page.evaluate(() => document.title);
const text = () => page.evaluate(() => document.body.innerText);
if (!loaded) return { loaded, title, text: (await text()).slice(0, 3000) };
await page.waitForTimeout(500);
await page.locator("button[data-testid=full-text-download]").first().click();
await until(() => /JPG Only/.test(document.body.innerText), 10);
const before = await text();
const dialog = page.getByRole("dialog");
await dialog.getByText("JPG Only").first().click();
// Not every browser we drive can listen in. The download still works without.
const listening = typeof network !== "undefined" &&
  await network.start().then(() => true, () => false);
await dialog.getByRole("button", { name: "Download", exact: true }).click();
// Long enough for a refusal to show. The file itself is waited for later.
await page.waitForTimeout(4000);
const heard = listening ? await network.stop().catch(() => null) : null;
// Only the status and the plain address. Headers and queries can hold sign-ins.
const answers = (heard?.exchanges ?? []).flatMap(({ request, response }) => {
  const { hostname, pathname } = new URL(request.url);
  if (!/(^|\\.)familysearch\\.org$/.test(hostname)) return [];
  const type = response?.headers?.find((h) => /^content-type$/i.test(h.name));
  return [{
    status: response?.status ?? null,
    from: (hostname + pathname).slice(0, 200),
    type: (type?.value ?? "").slice(0, 60),
  }];
}).slice(-20);
const said = (await text()).slice(-3000);
const locked = /[^.\\n]*(?:only (?:be )?(?:available|downloaded|viewed) (?:at|in)|visit) an? (?:FamilySearch|family search|affiliate)[^.\\n]*/i
  .exec(said)?.[0].trim() ?? null;
return {
  loaded,
  title,
  text: said,
  answers,
  // The page's own footer can say the same.
  locked: locked && !before.includes(locked) ? locked : null,
};`;

async function openAndSave(context: Context, from: string, number?: number) {
  await checkHold(context, "search");
  const address = (ark: string) =>
    `https://www.familysearch.org/ark:/61903/${ark}`;
  const { found, handles } = await visit(
    context,
    "search",
    () =>
      browse(
        openScript(`${address(from)}?view=fullText&lang=en`, number),
        context.signal,
      ),
  );
  const { ark, text, image } = z.object({
    ark: z.string(),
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
    throw new Error(
      `The page did not show a transcript. Nothing saved.${
        number ? ` Image ${number} is ${ark}.` : ""
      }`,
    );
  }
  return {
    dataHandles: [
      ...handles,
      await context.writeResource("page", `page-${slug(ark)}`, {
        ark,
        url: address(ark),
        title,
        image,
        machineText: body,
        at: now(),
      }),
    ],
  };
}

export const behavior = {
  type: "@josh/genealogy/familysearch",
  version: "2026.12.24.5",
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
        return await openAndSave(context, args.ark);
      },
    },
    open_image: {
      kind: "update",
      description:
        "Go to an image by its number in the same film, and save it as open_page does. For stepping through a book",
      arguments: OpenImage,
      execute: (args: z.infer<typeof OpenImage>, context: Context) =>
        openAndSave(context, args.ark, args.image),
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
          { gap: DOWNLOAD_GAP },
        );
      },
    },
  },
};
