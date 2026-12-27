// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import { browse } from "../../../_shared/browse.ts";
import { type Context, keepAttributes } from "../../../_shared/runtime.ts";
import {
  asking,
  download,
  downloadFiles,
  downloadResources,
  search,
  searchResources,
  siteMethods,
  Year,
} from "../../../_shared/site.ts";

type StateCodes = Record<string, string>;

// deno-fmt-ignore
const STATES: StateCodes = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca",
  colorado: "co", connecticut: "ct", delaware: "de", "district of columbia": "dc",
  florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il",
  indiana: "in", iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la",
  maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi",
  minnesota: "mn", mississippi: "ms", missouri: "mo", montana: "mt",
  nebraska: "ne", nevada: "nv", "new hampshire": "nh", "new jersey": "nj",
  "new mexico": "nm", "new york": "ny", "north carolina": "nc",
  "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or",
  pennsylvania: "pa", "rhode island": "ri", "south carolina": "sc",
  "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut",
  vermont: "vt", virginia: "va", washington: "wa", "west virginia": "wv",
  wisconsin: "wi", wyoming: "wy",
};

const Search = z.object({
  text: z.string().min(2).describe(
    'Words to find. Quote a full name: "Ann Example"',
  ),
  place: z.string().toLowerCase().refine((s) => s in STATES, {
    message: "Give a U.S. state's full name.",
  }).optional().describe("State the paper was printed in"),
  from: Year.optional(),
  to: Year.optional(),
  ...asking,
  limit: z.number().int().min(1).max(200).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const GetPage = z.object({
  id: z.string().regex(/^\d+$/).describe("The number in the page's address"),
  by: z.string(),
});

const searchScript = (url: string, limit: number) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
await until(() => /^[\\d,]+ match(es)?$|No good matches/m.test(document.body.innerText));
await page.waitForTimeout(1000);
const count = () => page.evaluate(() => document.querySelectorAll("[class*=SearchResult_ArticleResult]").length);
const deadline = Date.now() + 40000;
let lost = 0;
for (let n = await count(); n > 0 && n < ${limit} && lost < 2 && Date.now() < deadline; ) {
  // Pressed from inside the page: a mouse click can hang in a background tab.
  const pressed = await page.evaluate(() => {
    const more = [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === "Show more results");
    more?.click();
    return !!more;
  });
  if (!pressed) break;
  for (let i = 0; i < 10 && (await count()) === n; i++) {
    await page.screenshot();
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
  // A press too soon after the last one does nothing, so try once more.
  lost = (await count()) === n ? lost + 1 : 0;
  n = await count();
}
return await page.evaluate(() => {
  const text = document.body.innerText;
  const total = /^([\\d,]+) match(?:es)?$/m.exec(text);
  return {
    total: total ? Number(total[1].replaceAll(",", "")) : /No good matches/.test(text) ? 0 : null,
    hits: [...document.querySelectorAll("[class*=SearchResult_ArticleResult]")].map((card) => {
      const id = /\\/image\\/(\\d+)/.exec(card.querySelector("a[href*='/image/']")?.getAttribute("href") ?? "")?.[1] ?? card.id;
      const spaces = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
      return {
        id,
        title: spaces(card.querySelector("h2")?.innerText),
        url: "https://www.newspapers.com/image/" + id + "/",
        preview: [...card.querySelectorAll("h2 ~ span")].map((s) => spaces(s.innerText)).join(", "),
      };
    }),
    text: text.slice(0, 3000),
  };
});`;

/** The site refuses the 31st in an hour. A few are left for the owner. */
const DOWNLOADS_AN_HOUR = 27;
/**
 * Two to four minutes between searches (average ~3 minutes) to stay well under
 * Newspapers.com's rolling daily/burst limit; one to two minutes between downloads.
 */
const PACE = { search: 120, download: 60 };

const downloadScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const loaded = await until(() => document.querySelector("#btn-print"));
const title = await page.evaluate(() => document.title);
const text = () => page.evaluate(() => document.body.innerText);
if (!loaded) return { loaded, title, text: (await text()).slice(0, 3000) };
await page.waitForTimeout(1500);
// A narrow window folds this button into a menu, where a real click can't reach it.
await page.evaluate(() => document.querySelector("#btn-print").click());
await until(() => /Entire Page/.test(document.body.innerText), 10);
await page.getByRole("button", { name: "Entire Page" }).first().click();
await until(() => /Save as JPG/.test(document.body.innerText), 10);
const answers = await answersTo(
  () => page.getByRole("link", { name: "Save as JPG" }).click(),
  "newspapers.com",
);
return { loaded, title, text: (await text()).slice(-3000), answers };`;

/** Behavior definition for searching Newspapers.com and saving page images. */
export const behavior = {
  type: "@josh/genealogy/newspapers-com",
  version: "2026.12.27.2",
  description:
    "Search Newspapers.com and save pages, in your own signed-in browser.",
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
        "Search newspaper pages. Returns the saved search when it is under six months old",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const { text, place, from, to } = args;
        const url = new URL("https://www.newspapers.com/search/results/");
        url.searchParams.set("keyword", text);
        if (from) url.searchParams.set("date-start", String(from));
        if (to) url.searchParams.set("date-end", String(to));
        if (place) url.searchParams.set("region", `us-${STATES[place]}`);
        return search(
          context,
          args,
          { text, place, from, to },
          url,
          () => browse(searchScript(url.href, args.limit), context.signal),
          PACE,
        );
      },
    },
    download: {
      kind: "update",
      description: "Save one whole newspaper page",
      arguments: GetPage,
      execute: (args: z.infer<typeof GetPage>, context: Context) => {
        const url = `https://www.newspapers.com/image/${args.id}/`;
        // Such as Example_Times_1910_03_10_7.jpg
        const named = /_\d{4}_\d{2}_\d{2}_/;
        return download(context, args, url, downloadScript(url), named, {
          pace: PACE,
          perHour: DOWNLOADS_AN_HOUR,
        });
      },
    },
  },
};
