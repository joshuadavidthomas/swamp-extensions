import { z } from "npm:zod@4";
import { browse } from "../../../../_shared/browse.ts";
import {
  type Context,
  type JsonValue,
  JsonValueSchema,
  KEEP_EVERYTHING,
  now,
  slug,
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
  Year,
} from "../../../../_shared/site.ts";

const Search = z.object({
  text: z.string().min(2).describe("Words to find. Try spellings one by one"),
  place: z.string().optional().describe(
    'e.g. "Washington, Missouri". The site also returns similar places',
  ),
  from: Year.optional(),
  to: Year.optional(),
  ...asking,
  limit: z.number().int().min(1).max(100).default(100).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const Name = z.string().trim().min(1).optional();
const Records = z.object({
  givenName: Name,
  surname: Name,
  place: Name.describe("Place of the selected event, smallest part first"),
  from: Year.optional(),
  to: Year.optional(),
  eventType: z.enum(["any", "birth", "marriage", "death", "residence"])
    .default("any").describe("Which event the place and years refer to"),
  collectionId: z.union([
    z.string().regex(/^\d+$/),
    z.number().int().positive(),
  ])
    .describe("Numeric ID from the collection's address").optional(),
  spouseGivenName: Name,
  spouseSurname: Name,
  fatherGivenName: Name,
  fatherSurname: Name,
  motherGivenName: Name,
  motherSurname: Name,
  ...asking,
  limit: z.number().int().min(1).max(100).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).refine((a) => a.givenName || a.surname, "Give a first name or surname.")
  .refine((a) => !a.from || !a.to || a.from <= a.to, "Years are backwards.");
type Records = z.infer<typeof Records>;

function recordsAddress(args: Records) {
  const url = new URL("https://www.familysearch.org/en/search/record/results");
  const q = url.searchParams;
  q.set("count", String(args.limit));
  const event = {
    any: "any",
    birth: "birthLike",
    marriage: "marriageLike",
    death: "deathLike",
    residence: "residence",
  }[args.eventType];
  for (
    const key of [
      "givenName",
      "surname",
      "spouseGivenName",
      "spouseSurname",
      "fatherGivenName",
      "fatherSurname",
      "motherGivenName",
      "motherSurname",
    ] as const
  ) {
    if (args[key]) q.set(`q.${key}`, args[key]);
  }
  if (args.place) q.set(`q.${event}Place`, args.place);
  if (args.from) q.set(`q.${event}Date.from`, String(args.from));
  if (args.to) q.set(`q.${event}Date.to`, String(args.to));
  if (args.collectionId) q.set("f.collectionId", String(args.collectionId));
  return url;
}

// One row can link to the indexed person and to a picture of the page.
// Prefer the person. Never take a link to a relative for a separate result.
const recordsScript = (url: string) =>
  String.raw`
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
await until(() =>
  document.querySelector("main a[href*='ark:']") ||
  /no results found|no records found|create a free account or sign in/i.test(document.body.innerText) ||
  /\/(?:login|sign-?in)\b/i.test(location.pathname)
);
await page.waitForTimeout(500);
return await page.evaluate(() => {
  const rows = [];
  for (const row of document.querySelectorAll("main tr, main [role=row], main article")) {
    const links = [...row.querySelectorAll("a[href*='ark:']")];
    const link = links.find(a => /\/1:1:/.test(a.href)) ?? links.find(a => /\/3:1:/.test(a.href));
    if (!link) continue;
    const cells = [...row.querySelectorAll("td, th, [role=cell], [role=rowheader]")]
      .map(c => c.innerText.trim()).filter(Boolean);
    rows.push({ href: link.href, cells: cells.length ? cells : [row.innerText] });
  }
  const text = document.body.innerText;
  return {
    path: location.pathname,
    text: /\bsign\s+in\b/i.test(text) ? "Sign in" : text.slice(0, 4000),
    rows,
  };
});`;

const Results = z.object({
  path: z.string().default(""),
  text: z.string(),
  rows: z.array(z.object({ href: z.string(), cells: z.array(z.string()) }))
    .default([]),
});

/** Keep every event in the preview. Only split out a clearly labelled date and place. */
function recordEvent(events: string, wanted: Records["eventType"]) {
  const lines = events.replace(/\s+/g, " ").trim().split(
    /(?=\b(?:birth|christening|marriage|residence|death|burial|census|baptism|event)\b\s*[:•]?\s*\d)/i,
  );
  const selected = lines.find((s) => s.toLowerCase().startsWith(wanted)) ??
    lines[0];
  const match =
    /^\w+\s*[:•]?\s*((?:\d{1,2} [a-z]+\.? |[a-z]+ \d{1,2},? )?\d{4})\b[ ,•]*(.*)$/i
      .exec(selected ?? "");
  return { date: match?.[1], place: match?.[2]?.trim() || undefined };
}

const hitTitle = (names: string[]) => {
  const first = names[0];
  const last = names.at(-1);
  return last && last !== first ? `${first} — ${last}` : first;
};

function recordResults(found: JsonValue | undefined, args: Records) {
  const { path, text, rows } = Results.parse(found);
  // Signed-out visitors can see a convincing table of 1950 census results.
  if (
    /\/(?:login|log-in|sign-?in)\b/i.test(path) ||
    /create\s+(?:a\s+)?free\s+account\s+or\s+sign\s+in|\bsign in\b/i.test(text)
  ) {
    return { text: "Sign in", total: null, hits: [] };
  }
  const count =
    /(?:historical records? )?search results\s*\(([\d,]+)\)/i.exec(text) ??
      /\b([\d,]+)\s+(?:results|records)\b/i.exec(text);
  const total = count ? Number(count[1].replaceAll(",", "")) : null;
  const seen = new Set<string>();
  const hits = rows.flatMap(({ href, cells }) => {
    const id = /\/ark:\/61903\/([13]:1:[A-Z0-9-]+)(?=[/?#]|$)/i.exec(href)?.[1];
    const names = cells[0]?.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    if (!id || !names?.length || seen.has(id)) return [];
    seen.add(id);
    return [{
      id,
      title: hitTitle(names),
      url: `https://www.familysearch.org/ark:/61903/${id}`,
      preview: cells.join(" · ").replace(/\s+/g, " ").slice(0, 1000),
      ...recordEvent(cells[1] ?? "", args.eventType),
    }];
  }).slice(0, args.limit);
  if (!hits.length && /no (?:results|records) found/i.test(text)) {
    return { total: 0, hits, text: "" };
  }
  // Missing rows or an unrecognised layout must never cache a false negative.
  return {
    total: hits.length > 0 && total !== null ? total : null,
    hits,
    text: text.slice(0, 1000),
  };
}

const Ark = z.string().regex(
  /^3:1:[A-Z0-9-]+$/,
  "Expected an ID like 3:1:3QS7-…",
);
const RecordArk = z.string().regex(
  /^1:1:[A-Z0-9-]+$/,
  "Expected a record ID like 1:1:MHDL-54V",
);
const OpenRecord = z.object({
  ark: RecordArk.describe("Indexed record ARK returned by search_records"),
  by: z.string().optional().describe(
    "Who asked (set automatically by the queue)",
  ),
  again: z.boolean().default(false).describe("Open it even if it is saved"),
});
const Open = z.object({
  ark: Ark,
  by: z.string().optional().describe(
    "Who asked (set automatically by the queue)",
  ),
  again: z.boolean().default(false).describe("Open it even if it is saved"),
});
const OpenImage = z.object({
  ark: Ark.describe("Any image in the same film or book"),
  image: z.number().int().min(1).describe("The image to go to, by number"),
  by: z.string().optional().describe(
    "Who asked (set automatically by the queue)",
  ),
});
const GetPage = z.object({
  id: Ark.describe("The image's ark, as open_page takes it"),
  by: z.string(),
});

const IndexedRecord = z.object({
  ark: z.string(),
  url: z.string(),
  title: z.string(),
  text: z.string().describe(
    "Indexed record details, household members, dates, places, and film/NARA publication/roll/page/line metadata",
  ),
  imageArk: z.string().nullable().describe(
    "First linked 3:1: image ARK on the record page, or null when no scan is linked",
  ),
  restricted: z.string().nullable().describe(
    "Affiliate library, FamilySearch Center, or contract restriction notice if shown, or null",
  ),
  at: z.string(),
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
      const marker = "LEARN MORE";
      const at = all.indexOf(marker);
      if (at < 0) return "";
      return all.slice(at + marker.length).replace(/Show Translation|Feedback/g, "").trim();
    });
    if (found && found !== not) return found;
    await page.waitForTimeout(400);
  }
  return "";
};`;

/** Page script to open an indexed 1:1: FamilySearch record and extract details, 3:1: image ARK, and any restriction notice. */
export const recordScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
await until(() =>
  document.querySelector("main h1, a[href*='3:1:']") ||
  /Record Not Found|Sign In|Access Denied/i.test(document.body.innerText)
);
await page.waitForTimeout(500);
return await page.evaluate(() => {
  const main = document.querySelector("main");
  const title = (
    main?.querySelector("h1")?.innerText ||
    document.querySelector("h1")?.innerText ||
    document.title ||
    ""
  ).trim();
  const text = (main?.innerText || document.body.innerText || "").trim();
  const links = [
    ...(main ? main.querySelectorAll("a[href*='3:1:']") : []),
    ...document.querySelectorAll("a[href*='3:1:']"),
  ];
  let imageArk = null;
  for (const a of links) {
    const match = /3:1:[A-Z0-9-]+/.exec(a.getAttribute("href") || a.href || "");
    if (match) {
      imageArk = match[0];
      break;
    }
  }
  const restricted =
    /[^.\\n]*(?:only (?:be )?(?:available|downloaded|viewed) (?:at|in)|visit) an? (?:FamilySearch|family search|affiliate)[^.\\n]*|[^.\\n]*contract restrictions[^.\\n]*|[^.\\n]*Image Unavailable[^.\\n]*/i
      .exec(text)?.[0].trim() ?? null;
  return {
    title,
    text: text.slice(0, 12000),
    imageArk,
    restricted,
  };
});`;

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

/** Page script to open a FamilySearch image and click JPG Only -> Download. */
export const downloadScript = (url: string) => `
await page.goto(${JSON.stringify(url)}, { waitUntil: "domcontentloaded" });
const loaded = await until(() =>
  document.querySelector("button[data-testid=full-text-download]") &&
  /LEARN MORE/.test(document.body.innerText)
);
const title = await page.evaluate(() => document.title);
const text = () => page.evaluate(() => document.body.innerText);
if (!loaded) return { loaded, title, text: (await text()).slice(0, 3000) };
await page.waitForTimeout(500);
const disabled = await page.evaluate(() => {
  const btn = document.querySelector("button[data-testid=full-text-download]");
  if (!btn) return null;
  const off = btn.matches(":disabled") ||
    btn.getAttribute("aria-disabled") === "true";
  if (!off) return null;
  const labelled = (btn.getAttribute("aria-labelledby") ?? "")
    .split(/\\s+/)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
  return (
    btn.getAttribute("aria-label") ||
    labelled ||
    btn.getAttribute("title") ||
    btn.textContent ||
    "Download button is disabled"
  ).trim();
});
if (disabled) {
  return {
    loaded,
    title,
    text: (await text()).slice(0, 3000),
    answers: [],
    locked: disabled,
  };
}
await page.locator("button[data-testid=full-text-download]").first().click();
await until(() => /JPG Only/.test(document.body.innerText), 10);
const before = await text();
const dialog = page.getByRole("dialog");
await dialog.getByText("JPG Only").first().click();
// Long enough for a refusal to show. The file itself is waited for later.
const answers = await answersTo(
  () => dialog.getByRole("button", { name: "Download", exact: true }).click(),
  "familysearch.org",
);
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

async function openRecordAndSave(context: Context, ark: string) {
  await checkHold(context, "search");
  const url = `https://www.familysearch.org/ark:/61903/${ark}`;
  const { found, handles } = await visit(
    context,
    "search",
    () => browse(recordScript(`${url}?lang=en`), context.signal),
  );
  const { title, text, imageArk, restricted } = z.object({
    title: z.string(),
    text: z.string(),
    imageArk: z.string().regex(/^3:1:[A-Z0-9-]+$/).nullable(),
    restricted: z.string().nullable(),
  }).parse(found);
  const blocked = !imageArk ? blockIn(text) : null;
  if (blocked) {
    return {
      dataHandles: [
        ...handles,
        await writeHold(context, "search", blocked),
      ],
    };
  }
  if (!text.trim()) {
    throw new Error(`Indexed record ${ark} loaded empty. Nothing saved.`);
  }
  return {
    dataHandles: [
      ...handles,
      await context.writeResource("record", `record-${slug(ark)}`, {
        ark,
        url,
        title: title || ark,
        text,
        imageArk,
        restricted,
        at: now(),
      }),
    ],
  };
}

/** Behavior definition for searching FamilySearch indexed and full-text records and downloading scans. */
export const behavior = {
  type: "@josh/genealogy/archives/familysearch",
  version: "2026.12.27.1",
  description:
    "Search FamilySearch's indexed records and full text and save page images, in your own signed-in browser.",
  globalArguments: z.object({}),
  resources: {
    ...searchResources,
    record: {
      description:
        "One indexed record page (1:1: ARK), its details, linked 3:1: image ARK, and any restriction notice",
      schema: IndexedRecord,
      ...KEEP_EVERYTHING,
    },
    page: {
      description: "One page's title, image number and automatic transcript",
      schema: PageText,
      ...KEEP_EVERYTHING,
    },
    ...browserDownloadResources,
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search_records: {
      kind: "update",
      description:
        "Find people in indexed historical records, including censuses and marriages. Index entries are leads, not scans",
      arguments: Records,
      execute: (args: Records, context: Context) => {
        const { by, question, again, limit, ...fields } = args;
        const url = recordsAddress(args);
        return search(
          context,
          { by, question, again, limit },
          {
            text: [args.givenName, args.surname].filter(Boolean).join(" "),
            ...fields,
          },
          url,
          async () =>
            recordResults(
              JsonValueSchema.optional().parse(
                await browse(recordsScript(url.href), context.signal),
              ),
              args,
            ),
        );
      },
    },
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
    open_record: {
      kind: "update",
      description:
        "Open an indexed 1:1: record page to extract its details, film/NARA metadata, linked 3:1: image ARK, and any affiliate/contract restriction notice",
      arguments: OpenRecord,
      execute: async (args: z.infer<typeof OpenRecord>, context: Context) => {
        const name = `record-${slug(args.ark)}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        return await openRecordAndSave(context, args.ark);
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
        return download(
          context,
          args,
          url,
          downloadScript(`${url}?view=fullText&lang=en`),
          { gap: DOWNLOAD_GAP },
        );
      },
    },
  },
};
