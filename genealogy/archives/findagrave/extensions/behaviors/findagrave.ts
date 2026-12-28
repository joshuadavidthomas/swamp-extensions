import { z } from "npm:zod@4";
import { browse } from "../../../../_shared/browse.ts";
import { siteDate } from "../../../../_shared/domain/dates.ts";
import { decodeStoredDate, StoredPlace } from "../../../../_shared/storage.ts";
import {
  type Context,
  JsonValueSchema,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../../_shared/runtime.ts";
import { blockIn } from "../../../../_shared/saved_search.ts";
import {
  asking,
  checkHold,
  download,
  downloadFiles,
  downloadResources,
  search,
  searchResources,
  siteMethods,
  visit,
  writeHold,
  Year,
} from "../../../../_shared/site.ts";

const HOST = "https://www.findagrave.com";
const PER_PAGE = 20;

const Within = z.union([1, 3, 5, 10, 25].map((n) => z.literal(n)));
/** Search argument schema for Find a Grave memorials. */
export const Search = z.object({
  last: z.string().min(2).describe("Surname"),
  first: z.string().optional(),
  place: z.string().optional().describe(
    "Where they are buried, as the site writes it: Greene County, Ohio. It is looked up, never guessed",
  ),
  cemetery: z.string().regex(/^\d+$/).optional().describe(
    "Only this cemetery: the number in its address",
  ),
  born: Year.optional(),
  died: Year.optional(),
  within: Within.default(5).describe(
    "Years either side of born and died. The site takes only 1, 3, 5, 10 or 25",
  ),
  ...asking,
  limit: z.number().int().min(1).max(100).default(40).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  ),
}).refine((s) => !(s.place && s.cemetery), {
  message: "Give a place or a cemetery, not both.",
});
const Open = z.object({
  id: z.string().regex(/^\d+$/).describe("Memorial number"),
  by: z.string(),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
});
const GetPhoto = z.object({
  id: z.string().regex(/^\d+\/\d+$/).describe(
    "Memorial number, a slash, then the photo's number: 1347/196397334",
  ),
  by: z.string(),
});

const Place = z.object({ asked: z.string(), id: z.string(), name: z.string() });
/** An age may follow: "4 Jul 1899 (aged 72)". It stays in the words. */
const DateOn = JsonValueSchema.optional().transform((said) => {
  const parsed = z.string().safeParse(said);
  return parsed.success
    ? siteDate(parsed.data, parsed.data.replace(/ \(aged .*\)$/, ""))
    : decodeStoredDate(said);
});
const Memorial = z.object({
  id: z.string(),
  url: z.string(),
  name: z.string(),
  born: DateOn,
  bornAt: StoredPlace.optional(),
  died: DateOn,
  diedAt: StoredPlace.optional(),
  cemetery: z.string(),
  cemeteryUrl: z.string(),
  plot: z.string(),
  inscription: z.string().describe("As a member typed it. Check the photo"),
  bio: z.string().describe("Written by members. A clue"),
  family: z.array(z.object({
    relation: z.string(),
    name: z.string(),
    url: z.string(),
  })).describe("Linked by members. Clues"),
  photos: z.array(z.object({
    id: z.string().describe("Give this to download"),
    type: z.string().describe(
      "Grave, Person, Family or Other, as a member set it. Often wrong. Other can be a certificate or clipping",
    ),
    caption: z.string(),
  })),
  photosMissing: z.number().default(0).describe(
    "Photos the site counts but didn't list. If not 0, look at the page yourself",
  ),
  at: z.string(),
});

/** The menu says SIGN IN on every page, which would look like being blocked. */
const TEXT = `
const text = () => page.evaluate(() =>
  document.body.innerText.replace(/^[\\s\\S]{0,400}?SIGN IN/, "").slice(0, 3000));
`;

const placeScript = (place: string) =>
  `${TEXT}
await page.goto("${HOST}/memorial/search", { waitUntil: "domcontentloaded" });
if (!await until(() => !!document.querySelector("#location.tt-input"))) {
  return { found: null, offered: [], text: await text() };
}
const box = page.locator("#location").first();
await box.click();
await box.pressSequentially(${JSON.stringify(place)}, { delay: 40 });
await until(() => document.querySelectorAll("#location_listbox [role=option]").length > 0, 12);
const offered = await page.evaluate(() =>
  [...document.querySelectorAll("#location_listbox [role=option]")].map((o) => o.innerText.trim()));
const plain = (s) => s.toLowerCase().replace(/, (usa|united states of america)$/, "").trim();
const match = offered.findIndex((o) => plain(o) === plain(${
    JSON.stringify(place)
  }));
if (match < 0) return { found: null, offered, text: await text() };
await page.locator("#location_listbox [role=option]").nth(match).click();
await until(() => !!document.querySelector("#locationId").value, 6);
return {
  found: { id: await page.evaluate(() => document.querySelector("#locationId").value), name: offered[match] },
  offered,
  text: "",
};`;

const searchScript = (url: string, pages: number, limit: number) =>
  `${TEXT}
let result = null;
for (let n = 1; n <= ${pages}; n++) {
  await page.goto(${
    JSON.stringify(url)
  } + "&page=" + n, { waitUntil: "domcontentloaded" });
  await until(() => /matching records? found/i.test(document.body.innerText));
  const next = await page.evaluate(() => {
    const count = /([\\d,]+)\\+? matching records? found/i.exec(document.body.innerText);
    return {
      total: count ? Number(count[1].replaceAll(",", "")) : null,
      hits: [...document.querySelectorAll(".memorial-item[id^=sr-]")].map((row) => {
        const lines = row.innerText.split("\\n").map((l) => l.trim())
          .filter((l) => l && !/^(No grave photo|Flowers have been left\\.?|Plot info:?)$/i.test(l));
        return {
          id: row.id.slice(3),
          title: lines[0],
          url: "${HOST}/memorial/" + row.id.slice(3),
          preview: lines.slice(1).join(" | ").slice(0, 300),
        };
      }),
    };
  });
  if (!result) result = next;
  else if (next.total === null) {
    // A later page that never loaded means the search isn't finished.
    result.total = null;
    break;
  } else result.hits.push(...next.hits);
  if (next.hits.length === 0 || result.hits.length >= Math.min(result.total ?? 0, ${limit})) break;
}
return { ...result, text: result.total === null ? await text() : "" };`;

/**
 * Every photo with its kind and caption, from the data the page came with. The
 * site sends them all at once: 19 of 19 on the fullest memorial we found, and it
 * allows 20, or 30 with a sponsor. "said" is its own count, so we would notice
 * if that changed.
 */
export const PHOTOS = `
const photos = () => page.evaluate(() => {
  const found = new Map();
  let said = 0;
  const marker = '{"__typename":"Photo","id":"';
  const readObject = (text, start) => {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  };
  for (const { textContent } of document.scripts) {
    if (!textContent) continue;
    let at = 0;
    while ((at = textContent.indexOf(marker, at)) >= 0) {
      const raw = readObject(textContent, at);
      at += marker.length;
      if (!raw) continue;
      try {
        const { id, path, caption, type } = JSON.parse(raw);
        if (id && path && type) {
          found.set(String(id), {
            id: String(id),
            path: String(path),
            caption: caption ?? "",
            type: String(type),
          });
        }
      } catch {
        // Ignore malformed inline script fragments.
      }
    }
    for (const [, n] of textContent.matchAll(/photosCount'>([\\d,]+)</g)) {
      said = Math.max(said, Number(n.replaceAll(",", "")));
    }
  }
  return { list: [...found.values()], said };
});`;

const memorialScript = (id: string) =>
  `${TEXT}${PHOTOS}
await page.goto(${
    JSON.stringify(`${HOST}/memorial/${id}`)
  }, { waitUntil: "domcontentloaded" });
if (!await until(() => !!document.querySelector("#bio-name"))) return { memorial: null, text: await text() };
const memorial = await page.evaluate(() => {
  const say = (selector) => (document.querySelector(selector)?.innerText ?? "").trim();
  const cemetery = document.querySelector("#cemeteryNameLabel")?.closest("a");
  return {
    url: location.href.split(/[?#]/)[0],
    name: say("#bio-name").split("\\n")[0].trim(),
    born: say("#birthDateLabel"),
    bornAt: say("#birthLocationLabel"),
    died: say("#deathDateLabel"),
    diedAt: say("#deathLocationLabel"),
    cemetery: [say("#cemeteryNameLabel"), say("#cemeteryCityName"), say("#cemeteryCountyName"), say("#cemeteryStateName")].filter(Boolean).join(", "),
    cemeteryUrl: cemetery?.href ?? "",
    plot: say("#plotValueLabel"),
    inscription: say("#inscriptionValue"),
    bio: say("#fullBio") || say("#partBio"),
    family: [...document.querySelectorAll("#family-grid a[href*='/memorial/']")].map((a) => ({
      relation: (document.getElementById(a.closest("ul")?.getAttribute("aria-labelledby"))?.innerText ?? "").trim(),
      name: (a.querySelector("[itemprop=name]") ?? a).innerText.trim().split("\\n")[0],
      url: a.href,
    })),
  };
});
await page.goto(memorial.url + "/photo", { waitUntil: "domcontentloaded" });
await until(() => /Memorial Photos|Add Photos/i.test(document.body.innerText), 12);
const { list, said } = await photos();
return {
  memorial: { ...memorial, photos: list.map(({ path: _, ...p }) => p), photosMissing: Math.max(0, said - list.length) },
  text: "",
};`;

const photoScript = (memorial: string, photo: string) =>
  `${TEXT}${PHOTOS}
await page.goto(${
    JSON.stringify(`${HOST}/memorial/${memorial}/-/photo`)
  }, { waitUntil: "domcontentloaded" });
await until(() => /Memorial Photos|Add Photos/i.test(document.body.innerText));
const title = await page.evaluate(() => document.title);
const { list, said } = await photos();
const wanted = list.find((p) => p.id === ${JSON.stringify(photo)});
if (!wanted && said > list.length) {
  throw new Error("The page gave only " + list.length + " of its " + said + " photos, and " + ${
    JSON.stringify(photo)
  } + " isn't one of them. Save it by hand.");
}
if (!wanted) return { loaded: false, title, text: await text() };
// The page's own "View original" link, opened and then saved.
await page.goto(wanted.path, { waitUntil: "load" });
await page.evaluate((name) => {
  const link = document.createElement("a");
  link.href = location.href;
  link.download = name;
  document.body.append(link);
  link.click();
}, ${
    JSON.stringify(`findagrave-${memorial}-${photo}`)
  } + (/\\.(jpe?g|png)/i.exec(wanted.path)?.[0] ?? ".jpg"));
return {
  loaded: true,
  title: [title, wanted.type + " photo", wanted.caption].filter(Boolean).join(". "),
  text: "",
};`;

const Looked = z.object({
  found: Place.omit({ asked: true }).nullable(),
  offered: z.array(z.string()),
  text: z.string(),
});

/** The site ignores a place it isn't given its own number for. */
async function findPlace(context: Context, asked: string) {
  const name = `place-${slug(asked)}`;
  const stored = await context.readResource(name);
  if (stored) return { place: Place.parse(stored), handles: [] };
  await checkHold(context, "search");
  const looked = await visit(
    context,
    "search",
    () => browse(placeScript(asked), context.signal),
    { another: true },
  );
  const { found, offered, text } = Looked.parse(looked.found);
  if (!found?.id) {
    const blocked = offered.length === 0 && blockIn(text);
    if (blocked) {
      return { handles: [await writeHold(context, "search", blocked)] };
    }
    throw new Error(
      `Find a Grave has no place called "${asked}".${
        offered.length > 0 ? ` It offers: ${offered.join("; ")}` : ""
      }`,
    );
  }
  const place = { asked, ...found };
  return {
    place,
    handles: [await context.writeResource("place", name, place)],
  };
}

/** Build the Find a Grave search URL for the given query and resolved place ID. */
export function searchUrl(
  args: z.infer<typeof Search>,
  locationId?: string,
): URL {
  const url = new URL(
    args.cemetery
      ? `${HOST}/cemetery/${args.cemetery}/memorial-search`
      : `${HOST}/memorial/search`,
  );
  const add = (key: string, value?: string | number) => {
    if (value !== undefined) url.searchParams.set(key, String(value));
  };
  add("firstname", args.first);
  add("lastname", args.last);
  add("locationId", locationId);
  for (const [key, year] of [["birth", args.born], ["death", args.died]]) {
    if (!year) continue;
    add(`${key}year`, year);
    add(`${key}yearfilter`, args.within);
  }
  add("orderby", "r");
  return url;
}

/** Behavior definition for searching Find a Grave memorials and downloading gravestone photos. */
export const behavior = {
  type: "@josh/genealogy/archives/findagrave",
  version: "2026.12.27.2",
  description:
    "Search Find a Grave, open memorials and save photos, in your own browser.",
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
    place: {
      description: "The site's own number for a place",
      schema: Place,
      ...KEEP_EVERYTHING,
    },
    memorial: {
      description: "What members wrote on one memorial, and its photos",
      schema: Memorial,
      ...KEEP_EVERYTHING,
    },
  },
  files: downloadFiles,
  methods: {
    ...siteMethods,
    search: {
      kind: "update",
      description: "Search memorials by name, burial place and years",
      arguments: Search,
      execute: async (args: z.infer<typeof Search>, context: Context) => {
        const { place, handles } = args.place
          ? await findPlace(context, args.place)
          : { place: undefined, handles: [] };
        if (args.place && !place) return { dataHandles: handles };
        const about = (year?: number) =>
          year && `${year - args.within} to ${year + args.within}`;
        const url = searchUrl(args, place?.id);
        const { dataHandles } = await search(
          context,
          args,
          {
            text: [args.first, args.last].filter(Boolean).join(" "),
            place: args.place,
            item: args.cemetery && `cemetery ${args.cemetery}`,
            born: about(args.born),
            died: about(args.died),
          },
          url,
          () =>
            browse(
              searchScript(
                url.href,
                Math.ceil(args.limit / PER_PAGE),
                args.limit,
              ),
              context.signal,
            ),
        );
        return { dataHandles: [...dataHandles, ...handles] };
      },
    },
    open_memorial: {
      kind: "update",
      description:
        "Save what a memorial says and list its photos. Look for ones marked Other",
      arguments: Open,
      execute: async (args: z.infer<typeof Open>, context: Context) => {
        const name = `memorial-${args.id}`;
        if (!args.again && await context.readResource(name)) {
          return { dataHandles: [] };
        }
        await checkHold(context, "search");
        const { found, handles } = await visit(
          context,
          "search",
          () => browse(memorialScript(args.id), context.signal),
        );
        const { memorial, text } = z.object({
          memorial: Memorial.omit({ id: true, at: true }).nullable(),
          text: z.string(),
        }).parse(found);
        if (!memorial) {
          const blocked = blockIn(text);
          if (blocked) {
            return {
              dataHandles: [
                ...handles,
                await writeHold(context, "search", blocked),
              ],
            };
          }
          throw new Error(`Memorial ${args.id} did not open. Nothing saved.`);
        }
        return {
          dataHandles: [
            ...handles,
            await context.writeResource("memorial", name, {
              ...memorial,
              id: args.id,
              photos: memorial.photos.map((p) => ({
                ...p,
                id: `${args.id}/${p.id}`,
              })),
              at: now(),
            }),
          ],
        };
      },
    },
    download: {
      kind: "update",
      description:
        "Save one photo, full size. Open the memorial for its number",
      arguments: GetPhoto,
      execute: (args: z.infer<typeof GetPhoto>, context: Context) => {
        const [memorial, photo] = args.id.split("/");
        return download(
          context,
          args,
          `${HOST}/memorial/${memorial}/-/photo#view-photo=${photo}`,
          photoScript(memorial, photo),
          new RegExp(`^findagrave-${memorial}-${photo}\\b`),
        );
      },
    },
  },
};
