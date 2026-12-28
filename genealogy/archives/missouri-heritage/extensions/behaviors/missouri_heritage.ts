import { z } from "npm:zod@4";
import { siteDate } from "../../../../_shared/domain/dates.ts";
import {
  decodeStoredDate,
  decodeStoredPlace,
} from "../../../../_shared/storage.ts";
import {
  choose,
  count,
  labelled,
  lines,
  page,
  words,
} from "../../../../_shared/html.ts";
import {
  type Ask,
  type Form,
  session,
  textOf,
} from "../../../../_shared/http.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../../_shared/runtime.ts";
import type { Hit, Page } from "../../../../_shared/saved_search.ts";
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
} from "../../../../_shared/site.ts";

const HOST = "https://s1.sos.mo.gov/Records/Archives/ArchivesMvc";
const FILES = "https://www.sos.mo.gov/images/archives";

/** Search argument schema for Missouri State Archives collections. */
export const Search = z.object({
  collection: z.enum([
    "deaths",
    "early-births",
    "early-deaths",
    "soldiers",
    "land",
  ])
    .describe(
      "deaths: certificates since 1910, with pictures. early-: registers before 1910, some counties. soldiers: service cards to World War I. land: state patents and sales",
    ),
  last: z.string().min(1),
  first: z.string().optional(),
  match: z.enum(["contains", "starts"]).default("contains").describe(
    "How the names have to match, for deaths and land",
  ),
  county: z.string().optional().describe("Not for soldiers"),
  from: Year.optional().describe("For deaths and land"),
  to: Year.optional(),
  relative: z.enum(["Spouse", "Father", "Mother"]).optional().describe(
    "For deaths: the name is this relative's, not the dead person's",
  ),
  conflict: z.string().optional().describe("For soldiers, such as Civil War"),
  unit: z.string().optional().describe("For soldiers"),
  ...asking,
  limit: z.number().int().min(1).max(500).default(100).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).superRefine((s, check) => {
  const { takes } = COLLECTIONS[s.collection];
  for (
    const key of [
      "county",
      "from",
      "to",
      "relative",
      "conflict",
      "unit",
    ] as const
  ) {
    if (s[key] !== undefined && !takes.includes(key)) {
      check.addIssue({
        code: "custom",
        path: [key],
        message: `${s.collection} can't be searched by ${key}.`,
      });
    }
  }
});
type Search = z.infer<typeof Search>;

const OpenRecord = z.object({
  id: z.string().regex(/^(early\/\d+|land\/\d+|soldiers\/[\w-]+\/\w+)$/)
    .describe("A result's ID. deaths have only a picture, so download that"),
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});
const GetImage = z.object({
  id: z.string().regex(
    /^(deaths\/\d{4}_\w+|land\/\d+\/\d+|soldiers\/[\w-]+\/\w+)$/,
  ).describe(
    "A death certificate's or soldier's ID, or a land record's with a slash and which picture: land/123/1",
  ),
  by: z.string(),
});

type Found = Omit<Hit, "isNew">;
type Collection = {
  /** Its part of the site. */
  path: string;
  takes: string[];
  /** The menu of counties on its form. */
  menu?: string;
  form: (s: Search, county: string) => Form;
  hit: (
    row: Record<string, string>,
    link: URL | null,
    names: string[],
  ) => Found;
};

const plain = (cells: (string | undefined)[]) =>
  cells.filter(Boolean).join(" | ");
const method = (s: Search) => s.match === "starts" ? "StartsWith" : "Contains";
const names = (s: Search): Form => ({
  LNSearchMethod: method(s),
  LastName: s.last,
  FNSearchMethod: method(s),
  FirstName: s.first ?? "",
  MNSearchMethod: method(s),
  MiddleName: "",
});
const years = (value?: number) => value === undefined ? "" : String(value);

/** "May _, 1941" is a day nobody could read. */
const dateOn = (said = "") => siteDate(said, said.replace(/ _+,/, ""));
const placeOn = (county = "") =>
  !county || /^(none given|unknown)\b/i.test(county)
    ? undefined
    : decodeStoredPlace(`${county}, Missouri`);

/** The register of a birth or death before the state kept certificates. */
const early = (what: "Birth" | "Death"): Collection => ({
  path: "BirthDeath",
  takes: ["county"],
  menu: `${what}County`,
  form: (s, county) => ({
    [`${what}County`]: county || "-- All Counties --",
    [`${what}NameSearch`]: [s.first, s.last].filter(Boolean).join(" "),
    [`${what}Submit`]: "Search",
  }),
  hit: ({ Name, Details: _, ...rest }, link) => ({
    id: `early/${link?.searchParams.get("id")}`,
    title: Name || "No name given",
    url: link?.href ?? HOST,
    preview: plain(Object.values(rest)),
  }),
});

type CollectionMap = Record<
  "deaths" | "early-births" | "early-deaths" | "soldiers" | "land",
  Collection
>;

/** Add a collection of theirs here. */
const COLLECTIONS: CollectionMap = {
  "deaths": {
    path: "DeathCertificates",
    takes: ["county", "from", "to", "relative"],
    menu: "CountyName",
    form: (s, county) => ({
      DeathCertNameSearchType: s.relative ?? "Deceased",
      ...names(s),
      BeginMonth: "0",
      BeginYear: years(s.from),
      EndMonth: "0",
      EndYear: years(s.to),
      CountyName: county || "-- Search All --",
      Search: "Search",
    }),
    hit: (row, link) => {
      const number = row["Certificate Number"];
      const picture = /\/(\d{4}_\w+)\.pdf$/i.exec(link?.pathname ?? "")?.[1];
      return {
        id: `deaths/${picture ?? `${number}-${row["Date of Death"]}`}`,
        title: row.Name,
        url: link?.href ?? `${HOST}/DeathCertificates`,
        date: dateOn(row["Date of Death"]),
        place: placeOn(row.County),
        preview: plain([
          row["Date of Death"],
          row.County,
          row.Age && `age ${row.Age}`,
          `certificate ${number}`,
          picture ? "" : "no picture",
        ]),
      };
    },
  },
  "early-births": early("Birth"),
  "early-deaths": early("Death"),
  "soldiers": {
    path: "Soldiers",
    takes: ["conflict", "unit"],
    form: (s) => ({
      Name: [s.last, s.first].filter(Boolean).join(", "),
      NameOfUnit: s.unit ?? "",
      Conflict: s.conflict ?? "All",
      Branch: "all",
      Submit: "Submit",
    }),
    hit: (row, link) => ({
      id: `soldiers/${
        (link?.searchParams.get("conflict") ?? row.Conflict).replaceAll(
          " ",
          "_",
        )
      }/${link?.searchParams.get("id")}`,
      title: row.Name,
      url: link?.href ?? HOST,
      preview: plain([row.Conflict, row.Unit, row.Company]),
    }),
  },
  "land": {
    path: "Land",
    takes: ["county", "from", "to"],
    menu: "CountyName",
    form: (s, county) => ({
      ...names(s),
      NameNotes: "",
      YearRangeBegin: years(s.from),
      YearRangeEnd: years(s.to),
      Section: "",
      Township: "",
      Range: "",
      CountyName: county,
      SeriesName: "",
      Search: "Search",
      hdnSearchId: "Name",
    }),
    hit: (row, link, people) => ({
      id: `land/${link?.searchParams.get("id")}`,
      title: `${row.Series}: ${people.slice(0, 3).join("; ")}${
        people.length > 3 ? ` and ${people.length - 3} more` : ""
      }`,
      url: link?.href ?? HOST,
      date: decodeStoredDate(row.Year),
      place: placeOn(row.County),
      preview: plain([
        row.County,
        row.Year,
        row.Section && `section ${row.Section}`,
        row.Township && `township ${row.Township}`,
        row.Range && `range ${row.Range}`,
        people.join("; "),
      ]).slice(0, 400),
    }),
  },
};

/** One page of results. A null total means it isn't a results page. */
export function resultsOn(
  html: string,
  base: string,
  collection: Search["collection"],
): Page {
  const root = page(html);
  const text = words(root.querySelector("main") ?? root);
  if (/No records were found/i.test(text)) return { total: 0, hits: [], text };
  const said = words(root.querySelector(".RecordMessage"));
  const total = count(
    /(?:of|Showing) ([\d,]+)(?: records?)?$/i.exec(said)?.[1],
  );
  if (total === null) return { total, hits: [], text };
  const { hit } = COLLECTIONS[collection];
  return {
    total,
    text: "",
    hits: root.querySelectorAll("table.SmartGrid tbody tr").map((row) => {
      const href = row.querySelector("a[href]")?.getAttribute("href");
      return hit(
        labelled(row),
        href ? new URL(href, base) : null,
        lines(row.querySelector('td[data-label="Names"]')),
      );
    }),
  };
}

const PER_PAGE = 50;
async function runSearch(args: Search, signal: AbortSignal): Promise<Page> {
  const { path, menu, form } = COLLECTIONS[args.collection];
  const ask = session(signal);
  const home = `${HOST}/${path}`;
  // The form gives us the session it wants to see again, and its counties.
  const start = page(textOf(await ask(home)));
  const county = args.county && menu ? choose(start, menu, args.county) : "";
  if (args.conflict) choose(start, "Conflict", args.conflict);
  await sleep(1000, signal);
  let reply = await ask(home, { form: form(args, county) });
  const found = resultsOn(textOf(reply), reply.url.href, args.collection);
  const pages = Math.ceil(Math.min(found.total ?? 0, args.limit) / PER_PAGE);
  for (let n = 2; n <= pages; n++) {
    await sleep(1500, signal);
    reply = await ask(
      `${home}/Results?PageNumber=${n}&recordsPerPage=${PER_PAGE}`,
    );
    const next = resultsOn(textOf(reply), reply.url.href, args.collection);
    if (next.total === null) return next;
    found.hits.push(...next.hits);
  }
  return found;
}

/** Where a record's own page is. */
function recordUrl(id: string) {
  const [collection, a, b] = id.split("/");
  if (collection === "soldiers") {
    return `${HOST}/Soldiers/Detail?id=${b}&conflict=${
      encodeURIComponent(a.replaceAll("_", " "))
    }`;
  }
  return `${HOST}/${
    collection === "land" ? "Land" : "BirthDeath"
  }/Detail?id=${a}`;
}

/** A record's labels and what stands beside or under them. */
export function recordOn(html: string, base: string) {
  const root = page(html);
  const main = root.querySelector("main") ?? root;
  const fields = main.querySelectorAll("tr").flatMap((row) => {
    const label = row.querySelector('th[scope="row"]');
    return label
      ? [[words(label), lines(row.querySelector("td")).join("; ")]]
      : Object.entries(labelled(row));
  }).filter(([, value]) => value).map(([name, value]) => ({ name, value }));
  const picture = main.querySelectorAll("a[href]")
    .map((a) => a.getAttribute("href")!)
    .find((href) => /\.(pdf|jpe?g|tiff?)$/i.test(href));
  return { fields, picture: picture ? new URL(picture, base).href : null };
}

const LandImages = z.array(z.object({
  ImageName: z.string().regex(/^[\w.-]+$/),
  FolderName: z.string().regex(/^[\w/-]+$/),
}));
/** The land patents' pictures come from a call their viewer makes. */
export function landPictures(answer: string): string[] {
  const first = JSON.parse(answer);
  const parsedString = z.string().safeParse(first);
  const images = parsedString.success ? JSON.parse(parsedString.data) : first;
  return LandImages.parse(images).map((i) =>
    `${FILES}/land/${i.FolderName}/${i.ImageName}`
  );
}
const landImages = async (ask: Ask, id: string) =>
  landPictures(
    textOf(await ask(`${HOST}/Land/GetLandImages`, { form: { Id: id } })),
  );

/** Open a record. Land needs a second call to know its pictures. */
async function openRecord(ask: Ask, id: string, signal: AbortSignal) {
  const url = recordUrl(id);
  const { fields, picture } = recordOn(textOf(await ask(url)), url);
  if (fields.length === 0) throw new Error(`${id} did not open.`);
  if (!id.startsWith("land/")) {
    return { fields, pictures: picture ? [{ id, url: picture }] : [] };
  }
  await sleep(1000, signal);
  return {
    fields,
    pictures: (await landImages(ask, id.split("/")[1])).map((url, i) => ({
      id: `${id}/${i + 1}`,
      url,
    })),
  };
}

/** Where the picture is that an ID stands for. */
async function pictureOf(ask: Ask, id: string, signal: AbortSignal) {
  const [collection, a, n] = id.split("/");
  if (collection === "deaths") {
    return `${FILES}/deathcerts/${a.slice(0, 4)}/${a}.PDF`;
  }
  let pictures: string[];
  let index = 0;
  if (collection === "land") {
    pictures = await landImages(ask, a);
    index = Number(n) - 1;
  } else {
    pictures = (await openRecord(ask, id, signal)).pictures.map((p) => p.url);
  }
  const url = pictures[index];
  if (!url) {
    throw new Error(`${id} has no such picture. It has ${pictures.length}.`);
  }
  return url;
}

/** Behavior definition for searching Missouri State Archives collections and downloading scans. */
export const behavior = {
  type: "@josh/genealogy/archives/missouri-heritage",
  version: "2026.12.27.2",
  description:
    "The Missouri State Archives online: death certificates, earlier births and deaths, soldiers and land.",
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
    record: {
      description: "What one record's own page says, and its pictures",
      schema: z.object({
        id: z.string(),
        url: z.string(),
        fields: z.array(z.object({ name: z.string(), value: z.string() })),
        images: z.array(z.object({
          id: z.string().describe("Give this to download"),
          url: z.string(),
        })),
        at: z.string(),
      }),
      ...KEEP_EVERYTHING,
    },
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search: {
      kind: "update",
      description: "Search one of the archive's collections by name",
      arguments: Search,
      execute: (args: Search, context: Context) =>
        search(
          context,
          args,
          {
            text: [args.first, args.last].filter(Boolean).join(" "),
            place: args.county && `${args.county}, Missouri`,
            from: args.from,
            to: args.to,
            collection: args.collection,
            relative: args.relative,
            conflict: args.conflict,
            unit: args.unit,
            match: args.match === "starts" ? "starts" : undefined,
          },
          new URL(`${HOST}/${COLLECTIONS[args.collection].path}`),
          () => runSearch(args, context.signal),
          API,
        ),
    },
    open_record: {
      kind: "update",
      description:
        "Save what a land, soldier or early register record says, and list its pictures",
      arguments: OpenRecord,
      execute: async (args: z.infer<typeof OpenRecord>, context: Context) => {
        const name = `record-${slug(args.id)}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search");
        const { found, handles } = await visit(
          context,
          "search",
          () => openRecord(session(context.signal), args.id, context.signal),
          { pace: API },
        );
        return {
          dataHandles: [
            await context.writeResource("record", name, {
              id: args.id,
              url: recordUrl(args.id),
              fields: found.fields,
              images: found.pictures,
              at: now(),
            }),
            ...handles,
          ],
        };
      },
    },
    download: {
      kind: "update",
      description: "Save a death certificate, soldier's card or land page",
      arguments: GetImage,
      execute: (args: z.infer<typeof GetImage>, context: Context) =>
        fetchScan(context, args, {
          url: `${HOST}/${args.id}`,
          title: `Missouri State Archives, ${args.id}`,
          find: async (ask) => ({
            url: await pictureOf(ask, args.id, context.signal),
            title: `Missouri State Archives, ${args.id}`,
          }),
        }),
    },
  },
};
