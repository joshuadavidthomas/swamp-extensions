import { z } from "npm:zod@4";
import { siteDate } from "../../../../_shared/domain/dates.ts";
import { count, page, words } from "../../../../_shared/html.ts";
import { type Ask, session, textOf } from "../../../../_shared/http.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../../_shared/runtime.ts";
import type { Page } from "../../../../_shared/saved_search.ts";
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

const CATALOG = "https://catalog.archives.gov";
const AAD = "https://aad.archives.gov/aad";

const Settings = z.object({
  catalogKey: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "A key for the Catalog's official API, from a vault. It works without one",
  ),
});
type Settings = z.infer<typeof Settings>;
type Here = Context<Settings>;

/** The Catalog and the databases are different hosts. */
export const laneFor = (method: string) =>
  ["search", "open_record", "download"].includes(method) ? "catalog" : "aad";

const NaId = z.string().regex(/^\d+$/).describe(
  "National Archives Identifier, as search gives it",
);
const Search = z.object({
  text: z.string().min(2).describe(
    'Any of the words. Put quotes around ones that belong together: "Daniel Boone"',
  ),
  from: Year.optional(),
  to: Year.optional(),
  within: NaId.optional().describe(
    "Only in this series or record group. 300022 is Revolutionary War pensions",
  ),
  online: z.boolean().default(false).describe("Only what has pictures online"),
  ...asking,
  limit: z.number().int().min(1).max(200).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
});
const OpenRecord = z.object({
  id: NaId,
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});
const GetImage = z.object({
  id: z.string().regex(/^\d+\/\d+$/).describe(
    "The record's ID, a slash, then the picture's, as open_record lists them",
  ),
  by: z.string(),
});

const When = z.object({
  logicalDate: z.string().optional(),
  year: z.number().optional(),
}).nullish();
/** The fields we use. The Catalog leaves out whatever it doesn't know. */
const CatalogRecord = z.object({
  naId: z.union([z.number(), z.string()]).transform(String),
  title: z.string().default("Untitled"),
  levelOfDescription: z.string().default(""),
  scopeAndContentNote: z.string().default(""),
  coverageStartDate: When,
  coverageEndDate: When,
  productionDates: z.array(z.object({ logicalDate: z.string().optional() }))
    .nullish(),
  ancestors: z.array(z.object({
    naId: z.union([z.number(), z.string()]).transform(String),
    title: z.string().default(""),
    distance: z.number().default(0),
    recordGroupNumber: z.number().nullish(),
  })).default([]),
  digitalObjects: z.array(z.object({
    objectId: z.union([z.number(), z.string()]).transform(String),
    objectFilename: z.string().default(""),
    objectType: z.string().default(""),
    objectUrl: z.string(),
  })).default([]),
});
type CatalogRecord = z.infer<typeof CatalogRecord>;
const CatalogAnswer = z.object({
  body: z.object({
    hits: z.object({
      total: z.object({ value: z.number() }),
      hits: z.array(z.object({
        _source: z.object({ record: CatalogRecord }),
      })),
    }),
  }),
});

const recordUrl = (id: string) => `${CATALOG}/id/${id}`;
const spanOf = (r: CatalogRecord) => {
  const dates = [
    r.coverageStartDate,
    r.coverageEndDate,
    ...(r.productionDates ?? []),
  ];
  const values = new Set<string>();
  for (const date of dates) {
    if (date?.logicalDate) values.add(date.logicalDate);
  }
  return [...values].join(" to ");
};
/** From the record group down, as an archivist would cite it. */
const partOf = (r: CatalogRecord) =>
  r.ancestors.toSorted((a, b) => b.distance - a.distance).map((a) =>
    a.recordGroupNumber
      ? `Record Group ${a.recordGroupNumber}: ${a.title}`
      : a.title
  );

/**
 * Ask the Catalog. The website's own address needs no key. With a key we use the
 * official API, which takes the same questions.
 */
async function catalog(
  ask: Ask,
  query: Record<string, string | undefined>,
  key?: string,
) {
  const url = new URL(
    `${CATALOG}/${key ? "api/v2" : "proxy/v3"}/records/search`,
  );
  for (const [name, value] of Object.entries(query)) {
    if (value) url.searchParams.set(name, value);
  }
  const text = textOf(
    await ask(url, { headers: key ? { "x-api-key": key } : {} }),
  );
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(
      "The Catalog sent a web page, not records. Its address may have changed",
    );
  }
  const { hits } = CatalogAnswer.parse(answer).body;
  return {
    total: hits.total.value,
    records: hits.hits.map((h) => h._source.record),
  };
}

/** The Catalog writes a year as its first or last day. It rarely knows more. */
const dateOf = (span: string) =>
  siteDate(span, span.replace(/-(?:01-01|12-31)\b/g, ""));

/** Convert a National Archives Catalog record into a search hit. */
export const catalogHit = (r: CatalogRecord) => ({
  id: r.naId,
  title: r.title,
  url: recordUrl(r.naId),
  date: dateOf(spanOf(r)),
  preview: [
    r.levelOfDescription,
    spanOf(r),
    r.digitalObjects.length > 0
      ? `${r.digitalObjects.length} online`
      : "nothing online",
    ...partOf(r),
  ].filter(Boolean).join(" | ").slice(0, 400),
});

async function oneRecord(ask: Ask, id: string, key?: string) {
  const { records } = await catalog(ask, { naId_is: id }, key);
  const found = records.find((r) => r.naId === id);
  if (!found) throw new Error(`The Catalog has no record ${id}.`);
  return found;
}

/**
 * NUMIDENT is split by surname. These are the numbers its files have in the
 * databases, each with the last letter it holds. Names that don't start with a
 * letter are with Z.
 */
const NUMIDENT = {
  application: [
    ["B", 3446],
    ["D", 3447],
    ["G", 3428],
    ["J", 3429],
    ["L", 3430],
    ["N", 3432],
    ["R", 3433],
    ["T", 3434],
    ["Z", 3435],
  ],
  death: [
    ["B", 3400],
    ["D", 3401],
    ["G", 3402],
    ["J", 3403],
    ["L", 3404],
    ["O", 3405],
    ["R", 3406],
    ["T", 3407],
    ["Z", 3408],
  ],
  claim: [
    ["C", 3440],
    ["G", 3441],
    ["L", 3442],
    ["Q", 3443],
    ["T", 3444],
    ["Z", 3445],
  ],
} as const;
type Kind = keyof typeof NUMIDENT;
/** Resolve the AAD NUMIDENT file number for a record kind and surname initial. */
export const numidentFile = (kind: Kind, surname: string): number => {
  const trimmed = surname.trim();
  if (!trimmed) {
    throw new Error("Surname must contain at least one non-space character.");
  }
  const initial = trimmed[0].toUpperCase();
  const table = NUMIDENT[kind];
  const entry = /[A-Z]/.test(initial)
    ? table.find(([last]) => initial <= last)
    : undefined;
  return (entry ?? table[table.length - 1])[1];
};

const FileNumber = z.number().int().min(1).describe(
  "The database file's number: dt= in its address. World War II enlistments are 893 and 929",
);
const People = {
  ...asking,
  limit: z.number().int().min(1).max(200).default(50).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
};
const SearchPeople = z.object({
  file: FileNumber,
  fields: z.record(z.string(), z.string().min(1)).refine(
    (f) => Object.keys(f).length > 0,
    { message: "Fill in at least one field." },
  ).describe(
    "The form's own field titles and what to look for. Get one wrong and the error lists them all. A range of numbers is 1890-1900",
  ),
  ...People,
});
const SearchNumident = z.object({
  kind: z.enum(["application", "death", "claim"]).describe(
    "application names the parents and birthplace. claim often gives other names",
  ),
  last: z.string().trim().min(1),
  first: z.string().optional(),
  born: Year.optional(),
  ...People,
});
const OpenPerson = z.object({
  id: z.string().regex(/^\d+\/\d+$/).describe(
    "The file's number, a slash, then the row's, as the search gives it",
  ),
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});

/**
 * Nobody needs a Social Security number for a tree, and it shouldn't be lying
 * around. Some turn up under other headings, so any nine digits count as one.
 */
const isPrivate = (title: string, value: string) =>
  /SOCIAL SECURITY|\bSSN\b|(REFERENCE|OTHER|CLAIM) NUMBER|^FILLER/i.test(
    title,
  ) ||
  /^\d{3}-?\d{2}-?\d{4}\w{0,2}$/.test(value);
/** Some files write a name as DOE#JOHN#J######. */
const cell = (node: Parameters<typeof words>[0]) =>
  words(node).replace(/#+/g, " ").trim();

const personUrl = (id: string) => {
  const [file, row] = id.split("/");
  return `${AAD}/record-detail.jsp?dt=${file}&rid=${row}`;
};

/** The databases answer "Please wait" first, then the page if asked again. */
async function database(ask: Ask, url: URL | string, signal: AbortSignal) {
  for (let tries = 0; tries < 12; tries++) {
    const root = page(textOf(await ask(url)));
    if (
      !/please wait/i.test(
        words(root.querySelector("title")) || words(root).slice(0, 300),
      )
    ) {
      return root;
    }
    await sleep(3000, signal);
  }
  throw new Error("The databases kept saying to wait. Try again later");
}

type Column = { id: string; title: string; kind: "words" | "number" | "code" };

const OP_ALL_WORDS = 0;
const OP_EQUALS = 3;
const OP_BETWEEN = 8;

/** What a file can be searched by. */
export function formFields(root: ReturnType<typeof page>) {
  const columns = root.querySelectorAll(".fielded-search tr").flatMap(
    (row): (Column & { info: string })[] => {
      const input = row.querySelector('input[name^="nfo_"]');
      if (!input) return [];
      const id = input.getAttribute("name")!.slice(4);
      const info = input.getAttribute("value") ?? "";
      let kind: Column["kind"] = "words";
      if (row.querySelector(`input[name="cl_${id}"]`)) kind = "code";
      else if (info.startsWith("N")) kind = "number";
      return [{
        id,
        info,
        title: words(row.querySelector("td")),
        kind,
      }];
    },
  );
  const shown = root.querySelector('input[name="sc"]')?.getAttribute("value");
  if (!shown || columns.length === 0) {
    throw new Error(
      `The databases showed no search form: ${words(root).slice(0, 200)}`,
    );
  }
  return { columns, shown };
}

/** Build the National Archives AAD people-search URL for a file and field map. */
export function peopleUrl(
  file: number,
  { columns, shown }: ReturnType<typeof formFields>,
  fields: Record<string, string>,
) {
  const url = new URL(`${AAD}/display-partial-records.jsp`);
  const add = (name: string, value: string | number) =>
    url.searchParams.append(name, String(value));
  add("dt", file);
  // Without the columns it shows, the site finds nothing and doesn't say why.
  add("sc", shown);
  add("cat", "all");
  add("tf", "F");
  add("bc", "sl,fd");
  for (const name of ["q", "as_alq", "as_anq", "as_epq", "as_woq"]) {
    add(name, "");
  }
  for (const [title, value] of Object.entries(fields)) {
    const column = columns.find((c) =>
      c.title.toUpperCase() === title.toUpperCase()
    );
    if (!column || column.kind === "code") {
      throw new Error(
        `File ${file} can't be searched by "${title}". It takes: ${
          columns.filter((c) => c.kind !== "code").map((c) => c.title)
            .join(", ")
        }`,
      );
    }
    const [low, high] = column.kind === "number"
      ? value.split("-").map((v) => v.trim())
      : [value];
    add(`nfo_${column.id}`, column.info);
    let operator = OP_EQUALS;
    if (column.kind === "words") operator = OP_ALL_WORDS;
    else if (high) operator = OP_BETWEEN;
    add(`op_${column.id}`, operator);
    add(`txt_${column.id}`, low);
    if (column.kind === "number") add(`txt_${column.id}`, high ?? "");
  }
  return url;
}

/** One page of results. It has to say it looked for what we asked. */
export function peopleOn(
  root: ReturnType<typeof page>,
  file: number,
  asked: Record<string, string>,
): Page {
  const looked = root.querySelectorAll("#criteria .criteria-field").map((f) =>
    words(f).toUpperCase()
  );
  const missed = Object.keys(asked).filter((f) =>
    !looked.includes(f.toUpperCase())
  );
  const total = count(
    /found\s+([\d,]+)\s+partial records?\b/i.exec(words(root))?.[1],
  );
  if (total === null) {
    throw new Error(
      `The databases showed no results page: ${words(root).slice(0, 200)}`,
    );
  }
  if (missed.length > 0) {
    throw new Error(`The databases ignored ${missed.join(", ")}`);
  }
  const table = root.querySelectorAll("table").find((t) =>
    t.querySelector('a[href*="rid="]')
  );
  const titles = table?.querySelectorAll("th").map(words) ?? [];
  const hits = table?.querySelectorAll("tr").flatMap((row) => {
    const link = row.querySelector('a[href*="rid="]')?.getAttribute("href");
    const id = /[?&]rid=(\d+)/.exec(link ?? "")?.[1];
    if (!id) return [];
    const cells = row.querySelectorAll("td").map(cell)
      .map((value, i) => ({ title: titles[i] ?? "", value }))
      .filter((c) =>
        c.value && !isPrivate(c.title, c.value) && !/^View/i.test(c.title)
      );
    const name = cells.filter((c) => /NAME/i.test(c.title));
    return [{
      id: `${file}/${id}`,
      title: name.map((c) => c.value).join(" ") || `Row ${id}`,
      url: personUrl(`${file}/${id}`),
      preview: cells.map((c) => `${c.title}: ${c.value}`).join(" | ")
        .slice(0, 400),
    }];
  }) ?? [];
  return { total, hits, text: "" };
}

/** Everything a database says of one person, without their number. */
export function personOn(root: ReturnType<typeof page>) {
  const table = root.querySelectorAll("table").find((t) =>
    /^Field Title/i.test(words(t.querySelector("tr")))
  );
  return (table?.querySelectorAll("tr") ?? []).flatMap((row) => {
    const [title, value, meaning] = row.querySelectorAll("td").map(cell);
    return !value || !title || isPrivate(title, value) ? [] : [{
      title,
      value,
      meaning: meaning && meaning !== value ? meaning : "",
    }];
  });
}

const PER_PAGE = 50;
function searchPeople(
  context: Here,
  args: z.infer<z.ZodObject<typeof People>>,
  file: number,
  asked: Record<string, string>,
  filters: Record<string, string | number | undefined>,
) {
  const form = `${AAD}/fielded-search.jsp?dt=${file}&tf=F&cat=all&bc=sl`;
  return search(
    context,
    args,
    filters,
    new URL(form),
    async () => {
      const ask = session(context.signal);
      const get = async (url: URL | string) => {
        const root = await database(ask, url, context.signal);
        await sleep(1000, context.signal);
        return root;
      };
      const url = peopleUrl(file, formFields(await get(form)), asked);
      url.searchParams.set("rpp", String(PER_PAGE));
      const found: Page = { total: 0, hits: [], text: "" };
      for (let n = 1; found.hits.length < args.limit; n++) {
        url.searchParams.set("pg", String(n));
        const next = peopleOn(await get(url), file, asked);
        found.total = next.total;
        found.hits.push(...next.hits);
        if (next.hits.length === 0 || found.hits.length >= next.total!) break;
      }
      return found;
    },
    API,
    "aad",
  );
}

/** Behavior definition for searching the U.S. National Archives Catalog and AAD databases. */
export const behavior = {
  type: "@josh/genealogy/archives/national-archives",
  version: "2026.12.27.2",
  description:
    "The United States National Archives: its Catalog, and its databases of people such as NUMIDENT and army enlistments.",
  globalArguments: Settings,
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
      description: "One Catalog record, where it sits, and its pictures",
      schema: z.object({
        id: z.string(),
        url: z.string(),
        title: z.string(),
        level: z.string(),
        dates: z.string(),
        about: z.string(),
        partOf: z.array(z.string()),
        images: z.array(z.object({
          id: z.string().describe("Give this to download"),
          name: z.string(),
          type: z.string(),
        })),
        at: z.string(),
      }),
      ...KEEP_EVERYTHING,
    },
    person: {
      description:
        "What a database says of one person. Social Security numbers are left out",
      schema: z.object({
        id: z.string(),
        url: z.string(),
        file: z.string(),
        fields: z.array(z.object({
          title: z.string(),
          value: z.string(),
          meaning: z.string().describe("What a code stands for"),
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
      description:
        "Search the Catalog: pensions, service files, land entries and more. Most files aren't listed by name",
      arguments: Search,
      execute: (args: z.infer<typeof Search>, context: Here) => {
        const url = new URL(`${CATALOG}/search`);
        url.searchParams.set("q", args.text);
        return search(
          context,
          args,
          {
            text: args.text,
            from: args.from,
            to: args.to,
            item: args.within && `record ${args.within}`,
            online: args.online ? "yes" : undefined,
          },
          url,
          async () => {
            const ask = session(context.signal);
            const found: Page = { total: 0, hits: [], text: "" };
            const size = Math.min(args.limit, 50);
            for (let n = 1; found.hits.length < args.limit; n++) {
              if (n > 1) await sleep(1500, context.signal);
              const next = await catalog(ask, {
                q: args.text,
                startDate: args.from !== undefined
                  ? String(args.from)
                  : undefined,
                endDate: args.to !== undefined ? String(args.to) : undefined,
                ancestorNaId: args.within,
                availableOnline: args.online ? "true" : undefined,
                limit: String(size),
                page: String(n),
              }, context.globalArgs.catalogKey);
              found.total = next.total;
              found.hits.push(...next.records.map(catalogHit));
              if (next.records.length < size) break;
            }
            return found;
          },
          API,
          "catalog",
        );
      },
    },
    open_record: {
      kind: "update",
      description: "Save a Catalog record and list its pictures",
      arguments: OpenRecord,
      execute: async (args: z.infer<typeof OpenRecord>, context: Here) => {
        const name = `record-${args.id}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search", "catalog");
        const { found, handles } = await visit(
          context,
          "search",
          () =>
            oneRecord(
              session(context.signal),
              args.id,
              context.globalArgs.catalogKey,
            ),
          { pace: API, lane: "catalog" },
        );
        return {
          dataHandles: [
            await context.writeResource("record", name, {
              id: args.id,
              url: recordUrl(args.id),
              title: found.title,
              level: found.levelOfDescription,
              dates: spanOf(found),
              about: found.scopeAndContentNote,
              partOf: partOf(found),
              images: found.digitalObjects.map((o) => ({
                id: `${args.id}/${o.objectId}`,
                name: o.objectFilename,
                type: o.objectType,
              })),
              at: now(),
            }),
            ...handles,
          ],
        };
      },
    },
    search_people: {
      kind: "update",
      description:
        "Search one of the National Archives' databases by its own fields",
      arguments: SearchPeople,
      execute: (args: z.infer<typeof SearchPeople>, context: Here) => {
        const named = Object.entries(args.fields).filter(([title]) =>
          /NAME/i.test(title)
        );
        const others = Object.entries(args.fields).filter(([title]) =>
          !/NAME/i.test(title)
        );
        return searchPeople(context, args, args.file, args.fields, {
          ...Object.fromEntries(others),
          text: named.map(([, value]) => value).join(" ") || undefined,
          file: args.file,
        });
      },
    },
    search_numident: {
      kind: "update",
      description:
        "Search NUMIDENT: Social Security applications, deaths and claims, 1936 to 2007",
      arguments: SearchNumident,
      execute: (args: z.infer<typeof SearchNumident>, context: Here) => {
        const { kind, last, first, born } = args;
        const fields: Record<string, string> = {};
        if (first) fields["FIRST NAME"] = first;
        fields["LAST NAME"] = last;
        if (born) fields["DATE OF BIRTH (YEAR)"] = String(born);
        return searchPeople(
          context,
          args,
          numidentFile(kind, last),
          fields,
          {
            text: [first, last].filter(Boolean).join(" "),
            collection: `NUMIDENT ${kind}s`,
            born,
          },
        );
      },
    },
    open_person: {
      kind: "update",
      description:
        "Save everything a database row says, such as the parents on an application",
      arguments: OpenPerson,
      execute: async (args: z.infer<typeof OpenPerson>, context: Here) => {
        const name = `person-${slug(args.id)}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search", "aad");
        const { found, handles } = await visit(
          context,
          "search",
          () =>
            database(
              session(context.signal),
              personUrl(args.id),
              context.signal,
            ),
          { pace: API, lane: "aad" },
        );
        const fields = personOn(found);
        if (fields.length === 0) {
          throw new Error(`Row ${args.id} did not open. Nothing saved.`);
        }
        return {
          dataHandles: [
            await context.writeResource("person", name, {
              id: args.id,
              url: personUrl(args.id),
              file: words(found.querySelector("title"))
                .replace(/^.*Display Full Records?\s*-\s*/i, ""),
              fields,
              at: now(),
            }),
            ...handles,
          ],
        };
      },
    },
    download: {
      kind: "update",
      description: "Save one picture or PDF from a Catalog record",
      arguments: GetImage,
      execute: (args: z.infer<typeof GetImage>, context: Here) => {
        const [record, image] = args.id.split("/");
        return fetchScan(context, args, {
          url: recordUrl(record),
          title: `National Archives ${args.id}`,
          find: async (ask) => {
            const found = await oneRecord(
              ask,
              record,
              context.globalArgs.catalogKey,
            );
            const object = found.digitalObjects.find((o) =>
              o.objectId === image
            );
            if (!object) {
              throw new Error(`Record ${record} has no picture ${image}.`);
            }
            return {
              url: object.objectUrl,
              title: `${found.title}, ${object.objectFilename}`,
            };
          },
        }, { lane: "catalog" });
      },
    },
  },
};
