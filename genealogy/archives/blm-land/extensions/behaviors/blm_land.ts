import { z } from "npm:zod@4";
import { browse } from "../../../../_shared/browse.ts";
import { siteDate } from "../../../../_shared/domain/dates.ts";
import { decodeStoredPlace } from "../../../../_shared/storage.ts";
import { type Context, keepAttributes } from "../../../../_shared/runtime.ts";
import {
  asking,
  download,
  downloadFiles,
  downloadResources,
  search,
  searchResources,
  siteMethods,
} from "../../../../_shared/site.ts";
import { STATES } from "../../../../_shared/states.ts";

const HOST = "https://glorecords.blm.gov/s/advanced-search";
const PER_PAGE = 10;

/** Search argument schema for BLM GLO land patents and township survey plats. */
export const Search = z.object({
  kind: z.enum(["patent", "survey"]).default("patent").describe(
    "patent: first sale of federal land to someone. survey: the township plat",
  ),
  name: z.string().min(2).optional().describe(
    "For patents. The words have to stand together, so try it both ways round",
  ),
  loose: z.boolean().default(false).describe(
    "Any of the name's words, in any order. Brings back a great deal",
  ),
  text: z.string().min(2).optional().describe(
    "Words anywhere on the record, such as an accession number",
  ),
  state: z.string().toUpperCase().refine((s) => s in STATES, {
    message: "Give the two-letter code, such as MO.",
  }).optional(),
  county: z.string().optional().describe("As the site writes it: Adair"),
  ...asking,
  limit: z.number().int().min(1).max(40).default(20).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).refine((s) => s.name || s.text || (s.state && s.county), {
  message: "Give a name, words, or a state and county.",
}).refine((s) => !s.county || s.state, {
  message: "A county needs its state.",
}).refine((s) => s.kind === "patent" || !s.name, {
  message: "Surveys have no names. Give the state and county.",
});
const GetImage = z.object({
  id: z.string().regex(/^\d+$/).describe("A result's ID, as search gives it"),
  by: z.string(),
});

/** Build the BLM GLO advanced-search URL for the given search arguments. */
export function searchUrl(args: z.infer<typeof Search>): URL {
  const quoted = (text: string) => `"${text.replaceAll('"', "")}"`;
  const query = new URLSearchParams();
  query.set("q", args.text ? quoted(args.text) : "*");
  if (args.name) {
    query.set("s-name", args.loose ? args.name : quoted(args.name));
  }
  query.set("documenttype", args.kind === "patent" ? "Patent" : "Survey");
  if (args.state) query.set("geostatecodes", args.state);
  if (args.county) query.set("counties", args.county);
  const url = new URL(HOST);
  // The page reads its search from after the #.
  url.hash = `/search?${query}`;
  return url;
}

/** The records are drawn by a page inside the page. */
const FRAME = `
const frame = page.frameLocator('iframe[src*="glo-entry-prod"]');
const isTimeout = (error) => /timeout/i.test(String(error));
const said = () => frame.locator("body").innerText({ timeout: 1000 }).catch((error) => {
  if (isTimeout(error)) return "";
  throw error;
});
const text = async () =>
  (await page.evaluate(() => document.body.innerText).catch((error) => {
    if (isTimeout(error)) return "";
    throw error;
  }) + " " + await said()).slice(0, 3000);
// Only the part after the # changes, so start from an empty page to load it.
const open = async (url) => {
  await page.goto("about:blank");
  await page.goto(url, { waitUntil: "domcontentloaded" });
};`;

/**
 * The cards have no link or number of their own. The answer the page drew them
 * from has the numbers, in the same order, so we read that beside it.
 */
const searchScript = (url: string, pages: number) =>
  `${FRAME}
let total = null;
const hits = [];
for (let n = 1; n <= ${pages}; n++) {
  await network.start();
  await open(${JSON.stringify(url)} + "&page=" + n + "&pageSize=${PER_PAGE}");
  let body = "";
  for (let i = 0; i < 40; i++) {
    await page.screenshot();
    body = await said();
    if (/of [\\d,]+ results/i.test(body)) break;
    await page.waitForTimeout(400);
  }
  const { exchanges } = await network.stop();
  const count = /of ([\\d,]+) results/i.exec(body);
  if (!count) return { total: null, hits: [], text: await text() };
  total = Number(count[1].replaceAll(",", ""));
  if (total === 0) break;
  const answer = exchanges.filter((x) =>
    /\\/api\\/search\\?/.test(x.request.url) && x.response?.status === 200
  ).at(-1)?.response.body;
  const rawBody = answer?.text ?? answer ?? "";
  const ids = [];
  const collectIds = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) collectIds(item);
      return;
    }
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
      if ("documentID" in value && value.documentID != null) {
        ids.push(String(value.documentID));
      }
      for (const child of Object.values(value)) collectIds(child);
    }
  };
  if (rawBody && rawBody.trim) {
    try {
      collectIds(JSON.parse(rawBody));
    } catch {
      // Non-JSON responses surface as a count mismatch in hitsOn.
    }
  } else {
    collectIds(rawBody);
  }
  hits.push({ body, ids: [...new Set(ids)] });
  if (n * ${PER_PAGE} >= total) break;
}
return { total, pages: hits, text: "" };`;

const Answer = z.object({
  total: z.number().nullable(),
  pages: z.array(z.object({ body: z.string(), ids: z.array(z.string()) }))
    .default([]),
  text: z.string(),
});

/** What each card on a page of results says, by its own headings. */
export function cardsOn(body: string): Record<string, string>[] {
  return body.split(/^\s*View Details\s*$/m).slice(1).map((card) => {
    const found: Record<string, string[]> = {};
    let heading = "";
    for (const line of card.split("\n").map((l) => l.trim())) {
      const next = /^([A-Z][\w/()# ]*):$/.exec(line)?.[1];
      if (next) heading = next;
      else if (heading && line && !/^-+$/.test(line)) {
        const linesForHeading = found[heading] ?? [];
        linesForHeading.push(line.replace(/\t/g, " "));
        found[heading] = linesForHeading;
      }
    }
    return Object.fromEntries(
      Object.entries(found).map(([name, lines]) => [name, lines.join("; ")]),
    );
  });
}

/** Months come first here: 11-01-1859. Dashes alone mean there is no date. */
const dateOn = (said = "") =>
  /\d/.test(said)
    ? siteDate(said, said.replace(/^(\d\d)-(\d\d)-(\d{4})$/, "$3-$1-$2"))
    : undefined;

/** Parse BLM GLO search results into structured search hits. */
export function hitsOn({ body, ids }: { body: string; ids: string[] }) {
  const cards = cardsOn(body);
  if (cards.length !== ids.length) {
    throw new Error(
      `The page showed ${cards.length} records but gave numbers for ${ids.length}`,
    );
  }
  return cards.map((card, i) => {
    const place = [card.County, card.State].filter(Boolean).join(", ");
    const land = card["Land Description"]?.replace(/^Meridian[^;]*; ?/, "");
    const surveyed = card["Approved/Accepted Date"] !== undefined ||
      /survey/i.test(card["Document Type"] ?? "");
    const names = card["Name(s)"];
    return {
      id: ids[i],
      title: surveyed || !names
        ? `${card["Document Type"] ?? "Record"}: ${land || place}`
        : names,
      url: `${HOST}#/searchresults?documentid=${ids[i]}`,
      date: dateOn(card.Date ?? card["Approved/Accepted Date"]),
      place: decodeStoredPlace(place),
      preview: [
        card.Date ?? card["Approved/Accepted Date"],
        place,
        surveyed && names && `surveyor ${names}`,
        card["Accession #"] && `accession ${card["Accession #"]}`,
        card["Document#"] && `document ${card["Document#"]}`,
        land,
      ].filter(Boolean).join(" | ").slice(0, 400),
    };
  });
}

/**
 * Their viewer first shows one picture, then may change to the plat the record
 * belongs to. Its address holds a pass that runs out, so we never keep it.
 */
const imageScript = (id: string, name: string) =>
  `${FRAME}
await open(${JSON.stringify(`${HOST}#/searchresults?documentid=${id}`)});
const viewer = frame.locator("#documentImageViewer");
const source = () => viewer.getAttribute("src", { timeout: 300 }).catch((error) => {
  if (isTimeout(error)) return null;
  throw error;
});
let before = null;
let same = 0;
for (let i = 0; i < 60 && same < 4; i++) {
  await page.screenshot();
  const now = await source();
  same = now && now === before ? same + 1 : 0;
  before = now;
  await page.waitForTimeout(400);
}
if (!before) return { loaded: false, title: ${
    JSON.stringify(id)
  }, text: await text() };
const words = await said();
const got = await viewer.evaluate(async (frame, name) => {
  const reply = await fetch(frame.src);
  const { host, pathname } = new URL(frame.src);
  const type = reply.headers.get("content-type") ?? "";
  if (reply.ok) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(await reply.blob());
    link.download = name;
    document.body.append(link);
    link.click();
  }
  return { status: reply.status, from: host + pathname, type };
}, ${JSON.stringify(name)});
const line = (heading) => {
  const lines = words.split("\\n").map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => l.replace(/:$/, "") === heading);
  return at < 0 ? "" : lines[at + 1];
};
return {
  loaded: true,
  title: [${
    JSON.stringify(`Bureau of Land Management ${id}`)
  }, line("Name(s)"), line("Accession #")].filter(Boolean).join(", "),
  text: "",
  answers: [got],
};`;

/** Behavior definition for searching BLM federal land patents and township plats. */
export const behavior = {
  type: "@josh/genealogy/archives/blm-land",
  version: "2026.12.27.2",
  description:
    "Federal land patents and township survey plats at the Bureau of Land Management, in your own browser.",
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
        "Search patents by name, or survey plats by county. Only states whose land the federal government sold",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Context) => {
        const url = searchUrl(args);
        return search(
          context,
          args,
          {
            text: args.name && !args.loose
              ? `"${args.name}"`
              : args.name ?? args.text,
            words: args.name ? args.text : undefined,
            place: [args.county, args.state && STATES[args.state]]
              .filter(Boolean).join(", ") || undefined,
            collection: `${args.kind}s`,
          },
          url,
          async () => {
            const { total, pages, text } = Answer.parse(
              await browse(
                searchScript(url.href, Math.ceil(args.limit / PER_PAGE)),
                context.signal,
              ),
            );
            return { total, hits: pages.flatMap(hitsOn), text };
          },
        );
      },
    },
    download: {
      kind: "update",
      description: "Save a patent or survey plat as a PDF",
      arguments: GetImage,
      execute: (args: z.infer<typeof GetImage>, context: Context) =>
        download(
          context,
          args,
          `${HOST}#/searchresults?documentid=${args.id}`,
          imageScript(args.id, `glo-${args.id}.pdf`),
          new RegExp(`^glo-${args.id}\\.pdf$`),
        ),
    },
  },
};
