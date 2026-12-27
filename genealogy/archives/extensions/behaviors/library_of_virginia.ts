// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import { readDate } from "../../../_shared/domain/dates.ts";
import { choose, count, lines, page, words } from "../../../_shared/html.ts";
import { type Ask, session, textOf } from "../../../_shared/http.ts";
import {
  type Context,
  type JsonRecord,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../_shared/runtime.ts";
import type { Page } from "../../../_shared/saved_search.ts";
import {
  API,
  asking,
  checkHold,
  downloadFiles,
  downloadResources,
  fetchScan,
  search,
  searchResources,
  siteMethods,
  sleep,
  visit,
  Year,
} from "../../../_shared/site.ts";

const CHANCERY = "https://old.lva.virginia.gov/chancery";
const CATALOG = "https://lva.primo.exlibrisgroup.com";
const VIEW = "01LVA_INST:01LVA";
const IMAGES = "https://image.lva.virginia.gov";

/** Chancery causes and land grants are kept on different hosts. */
export const laneFor = (method: string, id?: JsonRecord[string]) =>
  method === "search_land" || String(id).startsWith("land/")
    ? "land"
    : "chancery";

/** Search argument schema for Library of Virginia chancery causes. */
export const SearchChancery = z.object({
  last: z.string().min(1).optional().describe("Surname of anyone in the cause"),
  first: z.string().optional().describe("Only with side"),
  side: z.enum(["plaintiff", "defendant"]).optional(),
  county: z.string().optional().describe("Or city, such as Albemarle"),
  from: Year.optional().describe("Year the cause ended"),
  to: Year.optional(),
  match: z.enum(["Exact", "Starts", "Includes"]).default("Exact"),
  ...asking,
  limit: z.number().int().min(1).max(400).default(100).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).refine((s) => s.last || s.county && s.from, {
  message: "Give a surname, or a county and years.",
}).refine((s) => !s.first || s.side && s.last, {
  message: "A first name needs a surname and a side.",
});
const OpenCase = z.object({
  id: z.string().regex(/^\d{3}-\d{4}-\d{3}\w*$/).describe(
    "The cause's ID, as search_chancery gives it: 003-1817-002",
  ),
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});
const SearchLand = z.object({
  text: z.string().min(2).describe(
    'A name, with quotes around it to keep it together: "Daniel Boone"',
  ),
  ...asking,
  limit: z.number().int().min(1).max(200).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const GetScan = z.object({
  id: z.string().regex(
    /^(chancery\/\d{3}-\d{4}-\d{3}\w*|land\/alma\d+)\/[1-9]\d{0,3}$/,
  ).describe(
    "chancery/003-1817-002/1 is a cause's first picture. land/alma990008330860205756/1 is the page a grant starts on, and /2 the page after",
  ),
  by: z.string(),
});

/** The causes on one page of results. A null total: there were no results. */
export function causesOn(html: string): Page {
  const root = page(html);
  const text = words(root.querySelector("body") ?? root);
  const total = count(/search returned ([\d,]+) record/i.exec(text)?.[1]);
  // Each cause is a few rows: its number, where it was heard, then the parties.
  const hits: Page["hits"] = [];
  const rows = total === null
    ? []
    : root.querySelectorAll('table[summary="Search Results Information"] tr');
  for (const [i, row] of rows.entries()) {
    const link = row.querySelector('a[href*="case_detail.asp"]');
    const id = /CFN=([\w-]+)/.exec(link?.getAttribute("href") ?? "")?.[1];
    if (!id) continue;
    const after = rows.slice(i + 1, i + 4);
    const [plaintiffs, defendants] = after[2]?.querySelectorAll("td")
      .map((cell) => lines(cell).join("; ")) ?? [];
    hits.push({
      id,
      title: `${plaintiffs || "?"} v. ${defendants || "?"}`,
      url: `${CHANCERY}/case_detail.asp?CFN=${id}`,
      preview: [words(after[0]), words(row.querySelector("span"))]
        .filter(Boolean).join(" | "),
    });
  }
  return { total, hits, text: total === null ? text.slice(-3000) : "" };
}

async function searchChancery(
  args: z.infer<typeof SearchChancery>,
  signal: AbortSignal,
): Promise<Page> {
  const ask = session(signal);
  const url = `${CHANCERY}/default.asp`;
  let county = "All";
  if (args.county) {
    county = choose(page(textOf(await ask(url))), "LOC", args.county);
    await sleep(1000, signal);
  }
  const { last = "", first = "", side, match } = args;
  const on = (which: string, value: string) => side === which ? value : "";
  const form = {
    LOC: county,
    plselect: match,
    plnlstName: on("plaintiff", last),
    pfselect: match,
    plnfrstName: on("plaintiff", first),
    dlselect: match,
    deflstName: on("defendant", last),
    dfselect: match,
    deffrstName: on("defendant", first),
    sn1select: match,
    surname1: side ? "" : last,
    sn2select: match,
    surname2: "",
    strDate1: String(args.from ?? ""),
    strDate2: String(args.to ?? ""),
    txtIndexNum: "",
    txtLclCFN: "",
    Submit: "Search",
  };
  const found: Page = { total: null, hits: [], text: "" };
  for (let n = 1; found.hits.length < args.limit; n++) {
    if (n > 1) await sleep(1500, signal);
    const html = textOf(
      await ask(url, { form: { ...form, intPage: String(n) } }),
    );
    // Given a county it can't read, it says there are no records.
    if (args.county && !/Searching the following localities/i.test(html)) {
      throw new Error(`The index didn't say it looked in ${args.county}.`);
    }
    const next = causesOn(html);
    if (next.total === null) return next;
    found.total = next.total;
    found.hits.push(...next.hits);
    if (next.hits.length === 0 || found.hits.length >= next.total) break;
  }
  return found;
}

const caseUrl = (id: string) => `${CHANCERY}/case_detail.asp?CFN=${id}`;

/** The addresses of a cause's pictures, first to last. */
export const casePictures = (html: string): string[] =>
  [...html.matchAll(/myImages\[(\d+)\]\s*=\s*"([^"]+)"/g)]
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map(([, , path]) => new URL(path, CHANCERY).href);
const picturesOf = async (ask: Ask, id: string) =>
  casePictures(textOf(await ask(`${CHANCERY}/case_images.asp?CFN=${id}`)));

/** What a cause's page says: rows of headings, each over a row of answers. */
export function causeOn(html: string) {
  const fields: { name: string; value: string }[] = [];
  let headings: string[] = [];
  const rows = page(html).querySelectorAll(
    'table[summary="Search Results Information"] tr',
  );
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (cells.every((c) => c.querySelector("strong"))) {
      headings = cells.map(words);
      continue;
    }
    cells.forEach((cell, i) => {
      const value = lines(cell).join("; ");
      if (value && headings[i]) fields.push({ name: headings[i], value });
    });
  }
  return fields;
}

const Land = z.object({
  pnx: z.object({
    display: z.object({
      title: z.array(z.string()).default(["Untitled"]),
      creationdate: z.array(z.string()).default([]),
      description: z.array(z.string()).default([]),
    }),
    control: z.object({ recordid: z.array(z.string()).min(1) }),
    addata: z.object({ url: z.array(z.string()).default([]) }).default({
      url: [],
    }),
  }),
});
type Land = z.infer<typeof Land>;
/** Schema for a Library of Virginia Primo land-grant search response. */
export const LandAnswer = z.object({
  info: z.object({ total: z.number() }),
  docs: z.array(Land),
});

const landUrl = (id: string) =>
  `${CATALOG}/discovery/fulldisplay?docid=${id}&context=L&vid=${VIEW}`;
/** Convert a Library of Virginia Primo land record into a search hit. */
export const landHit = ({ pnx }: Land) => {
  const id = pnx.control.recordid[0];
  return {
    id: `land/${id}`,
    title: pnx.display.title.join(" "),
    url: landUrl(id),
    date: readDate(pnx.display.creationdate[0]),
    preview: [
      ...pnx.display.creationdate,
      ...pnx.display.description,
      pnx.addata.url.length > 0 ? "" : "no picture",
    ].filter(Boolean).join(" | ").slice(0, 400),
  };
};

function landQuery(text: string, limit: number, offset: number) {
  const url = new URL(`${CATALOG}/primaws/rest/pub/pnxs`);
  url.search = new URLSearchParams({
    blendFacetsSeparately: "false",
    getMore: "0",
    inst: "01LVA_INST",
    lang: "en",
    limit: String(limit),
    offset: String(offset),
    // The catalog's own separator, so a comma in a name would end the name.
    q: `any,contains,${text.replaceAll(",", " ")}`,
    // Land office patents and grants, with the Northern Neck. Not the rest.
    multiFacets: "facet_lds04,include,LAN",
    qInclude: "",
    scope: "MyInstitution",
    skipDelivery: "Y",
    sort: "rank",
    tab: "LibraryCatalog",
    vid: VIEW,
  }).toString();
  return url;
}
const askLand = async (ask: Ask, url: URL) =>
  LandAnswer.parse(JSON.parse(textOf(await ask(url))));

/**
 * The scan behind a grant's link. Most open a viewer, whose address says which
 * folder and picture of the volume it shows. Newer ones are the file itself.
 */
export function scanBehind(link: URL, n: number): string {
  const folder = link.searchParams.get("dir");
  const image = link.searchParams.get("image_number");
  if (folder && image && /^[\w/-]+$/.test(folder) && /^\d+$/.test(image)) {
    return `${IMAGES}${folder}_${pageAfter(image, n)}.tif`;
  }
  if (!isFile(link)) {
    throw new Error(`The grant's link led to ${link.host}, not to a scan.`);
  }
  if (n === 1) return link.href;
  if (/_\d+\.tif$/i.test(link.pathname)) {
    return link.href.replace(
      /(\d+)(\.tif)$/i,
      (_, image, tif) => pageAfter(image, n) + tif,
    );
  }
  throw new Error("That grant is one file. Use /1.");
}
const isFile = (link: URL) => /\.(pdf|tif|jpe?g)$/i.test(link.pathname);
const pageAfter = (image: string, n: number) =>
  String(Number(image) + n - 1).padStart(image.length, "0");

async function landScan(ask: Ask, id: string, n: number) {
  const { docs } = await askLand(ask, landQuery(id.replace("alma", ""), 5, 0));
  const found = docs.find((d) => d.pnx.control.recordid.includes(id));
  if (!found) throw new Error(`The catalog has no grant ${id}.`);
  const link = found.pnx.addata.url[0];
  if (!link) throw new Error(`${id} has no picture online.`);
  const url = new URL(link);
  return {
    title: `${found.pnx.display.title.join(" ")}, page ${n}`,
    url: scanBehind(
      isFile(url) ? url : (await ask(url)).url,
      n,
    ),
  };
}

/** Behavior definition for searching Library of Virginia chancery causes and land grants. */
export const behavior = {
  type: "@josh/genealogy/library-of-virginia",
  version: "2026.12.27.2",
  description:
    "The Library of Virginia: chancery causes, land patents and grants, and the Northern Neck.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    ...searchResources,
    ...downloadResources,
    cause: {
      description:
        "What the index says of one chancery cause, and its pictures",
      schema: z.object({
        id: z.string(),
        url: z.string(),
        fields: z.array(z.object({ name: z.string(), value: z.string() })),
        pictures: z.number().int().describe(
          "Give download chancery/<id>/1 up to this number. 0: not scanned",
        ),
        at: z.string(),
      }),
      ...KEEP_EVERYTHING,
    },
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search_chancery: {
      kind: "update",
      description:
        "Search chancery causes: estates, divided land and debts, which often name whole families",
      arguments: SearchChancery,
      execute: (args: z.infer<typeof SearchChancery>, context: Context) =>
        search(
          context,
          args,
          {
            text: [args.first, args.last].filter(Boolean).join(" ") ||
              undefined,
            place: args.county && `${args.county}, Virginia`,
            from: args.from,
            to: args.to,
            collection: "chancery",
            side: args.side,
            match: args.match === "Exact" ? undefined : args.match,
          },
          new URL(`${CHANCERY}/default.asp`),
          () => searchChancery(args, context.signal),
          API,
          "chancery",
        ),
    },
    open_case: {
      kind: "update",
      description:
        "Save who is in a chancery cause and how many pictures it has",
      arguments: OpenCase,
      execute: async (args: z.infer<typeof OpenCase>, context: Context) => {
        const name = `cause-${slug(args.id)}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search", "chancery");
        const { found, handles } = await visit(context, "search", async () => {
          const ask = session(context.signal);
          const fields = causeOn(textOf(await ask(caseUrl(args.id))));
          if (fields.length === 0) throw new Error(`${args.id} did not open.`);
          await sleep(1000, context.signal);
          return { fields, pictures: (await picturesOf(ask, args.id)).length };
        }, { pace: API, lane: "chancery" });
        return {
          dataHandles: [
            await context.writeResource("cause", name, {
              id: args.id,
              url: caseUrl(args.id),
              ...found,
              at: now(),
            }),
            ...handles,
          ],
        };
      },
    },
    search_land: {
      kind: "update",
      description:
        "Search Virginia land patents and grants since 1623, with Northern Neck grants and surveys",
      arguments: SearchLand,
      execute: (args: z.infer<typeof SearchLand>, context: Context) =>
        search(
          context,
          args,
          { text: args.text, collection: "land" },
          landQuery(args.text, 50, 0),
          async () => {
            const ask = session(context.signal);
            const found: Page = { total: 0, hits: [], text: "" };
            while (found.hits.length < args.limit) {
              const at = found.hits.length;
              if (at > 0) await sleep(1500, context.signal);
              const next = await askLand(
                ask,
                landQuery(args.text, Math.min(50, args.limit - at), at),
              );
              found.total = next.info.total;
              found.hits.push(...next.docs.map(landHit));
              if (next.docs.length === 0 || found.hits.length >= found.total) {
                break;
              }
            }
            return found;
          },
          API,
          "land",
        ),
    },
    download: {
      kind: "update",
      description: "Save one picture of a chancery cause or land grant",
      arguments: GetScan,
      execute: (args: z.infer<typeof GetScan>, context: Context) => {
        const [kind, id, number] = args.id.split("/");
        const n = Number(number);
        const chancery = kind === "chancery";
        return fetchScan(context, args, {
          url: chancery ? caseUrl(id) : landUrl(id),
          title: args.id,
          find: async (ask) => {
            if (!chancery) return await landScan(ask, id, n);
            const pictures = await picturesOf(ask, id);
            if (!pictures[n - 1]) {
              throw new Error(
                `${id} has ${pictures.length} pictures, not ${n}.`,
              );
            }
            return {
              url: pictures[n - 1],
              title: `Chancery cause ${id}, picture ${n} of ${pictures.length}`,
            };
          },
        }, { lane: laneFor("download", args.id) });
      },
    },
  },
};
