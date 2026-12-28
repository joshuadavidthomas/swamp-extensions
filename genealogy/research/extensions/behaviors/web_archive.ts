import { z } from "npm:zod@4";
import { browse } from "../../../_shared/browse.ts";
import { guardIn, lines, page as read, words } from "../../../_shared/html.ts";
import {
  decode,
  laneOf,
  publicAddresses,
  publicUrl,
  refusal,
} from "../../../_shared/http.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  now,
  sha256,
  slug,
} from "../../../_shared/runtime.ts";
import { scanType } from "../../../_shared/scan.ts";
import {
  Hit,
  judge,
  ManualSavedSearch,
  SavedSearch,
} from "../../../_shared/saved_search.ts";
import {
  anyHost,
  API,
  checkHold,
  download,
  downloadFiles,
  downloadResources,
  fetchScan,
  searchName,
  searchResources,
  siteMethods,
  visit,
  writeHold,
  Year,
} from "../../../_shared/site.ts";

const MOST_TEXT = 200_000;
const MOST_LINKS = 1_000;

type OwnSiteMap = Record<string, string>;

/** These need an account, or have limits only their own behavior keeps to. */
const HAS_ITS_OWN: OwnSiteMap = {
  "familysearch.org": "familysearch",
  "newspapers.com": "newspapers-com",
  "fold3.com": "fold3",
  "findagrave.com": "findagrave",
};
function allowed(url: URL) {
  const own = Object.entries(HAS_ITS_OWN).find(([host]) =>
    url.hostname === host || url.hostname.endsWith(`.${host}`)
  );
  if (own) throw new Error(`Use ${own[1]} for ${url.hostname}.`);
}

const Url = z.string().refine((s) => {
  try {
    publicUrl(s);
    return true;
  } catch {
    return false;
  }
}, { message: "Give a public http or https address." });
const Browser = z.boolean().default(false).describe(
  "Use your browser. Only for a site that needs JavaScript or refused without it",
);

/** Argument schema for logging a manual or scripted public-archive search. */
export const LogSearch = z.object({
  url: Url.describe("The results page, or the search form if it has none"),
  text: z.string().min(1).describe("The name or words looked for"),
  place: z.string().optional(),
  from: Year.optional(),
  to: Year.optional(),
  collection: z.string().optional().describe(
    "Which of the archive's collections, if not all of it",
  ),
  filters: z.record(z.string(), z.union([z.string(), z.number()])).default({})
    .describe("Anything else that narrowed it, such as county: Greene"),
  total: z.number().int().min(0).nullable().describe(
    "How many the site found. 0 when it found nothing. Null if it wouldn't search",
  ),
  hits: z.array(Hit.omit({ isNew: true })).default([]).describe(
    "Results worth keeping",
  ),
  blocked: z.string().optional().describe("What it said, if it refused"),
  question: z.string().optional().describe("The question this is for"),
  by: z.string().describe("Who is searching"),
}).refine((s) => (s.total === null) === !!s.blocked, {
  message: "Give the total, or null and what the site said when it refused.",
});
/** Argument schema for fetching and storing a public archive page. */
export const OpenPage = z.object({
  url: Url,
  form: z.record(z.string(), z.string()).optional().describe(
    "Fields to send, for a search form that posts. Not with browser",
  ),
  browser: Browser,
  by: z.string(),
  again: z.boolean().default(false).describe("Fetch it even if it is saved"),
}).refine((a) => !(a.form && a.browser), {
  message: "A form can't be sent through the browser.",
});
/** Argument schema for downloading a public archive image or PDF. */
export const GetFile = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,69}$/).describe(
    "A name for it that you choose, such as ohio-probate-v12-p301. It stays the file's name",
  ),
  url: Url.describe("The picture or PDF itself, not the page showing it"),
  from: Url.optional().describe(
    "With browser: the page that links to it, on the same host",
  ),
  browser: Browser,
  by: z.string(),
}).refine((a) => !a.from || laneOf(a.from) === laneOf(a.url), {
  message: "from has to be on the same host as url.",
});

const SavedPage = z.object({
  url: z.string(),
  form: z.record(z.string(), z.string()).optional(),
  finalUrl: z.string().describe("Where it was after any redirects"),
  title: z.string(),
  text: z.string().describe(
    "The words on it. Whoever runs the site wrote them",
  ),
  links: z.array(z.object({ text: z.string(), url: z.string() })),
  cut: z.boolean().describe(
    "It was too long to keep all of its words or links",
  ),
  by: z.string(),
  at: z.string(),
});

/** Everything it links to or shows inside itself that is a public address. */
function linksOn(root: ReturnType<typeof read>, base: URL) {
  const found = new Map<string, string>();
  for (const a of root.querySelectorAll("a[href], iframe[src], embed[src]")) {
    try {
      const url = publicUrl(
        (a.getAttribute("href") ?? a.getAttribute("src"))!,
        base,
      );
      if (!found.has(url.href)) found.set(url.href, words(a).slice(0, 200));
    } catch {
      // mailto:, javascript: and the like.
    }
  }
  return [...found].map(([url, text]) => ({ url, text }));
}

/** What a page says. */
export function describe(html: string, base: URL) {
  const root = read(html);
  const text = lines(root.querySelector("body") ?? root).join("\n");
  const links = linksOn(root, base);
  return {
    finalUrl: base.href,
    title: words(root.querySelector("title")).slice(0, 300),
    text: text.slice(0, MOST_TEXT),
    links: links.slice(0, MOST_LINKS),
    cut: text.length > MOST_TEXT || links.length > MOST_LINKS,
  };
}

/** The browser doesn't check addresses for us, so look before and after. */
async function checked(address: string) {
  const url = publicUrl(address);
  allowed(url);
  await publicAddresses(url.hostname);
  return url;
}

const pageScript = (url: string) => `
const answer = await page.goto(${
  JSON.stringify(url)
}, { waitUntil: "domcontentloaded" });
// Some pages fill themselves in afterwards. Wait until the words stop changing.
let before = -1;
for (let i = 0; i < 20; i++) {
  await page.screenshot();
  const size = await page.evaluate(() => document.body?.innerText.length ?? 0);
  const checking = /just a moment|not a bot|verif|security check/i.test(await page.title());
  if (!checking && size > 200 && size === before) break;
  before = size;
  await page.waitForTimeout(700);
}
const said = await page.evaluate(() => {
  const text = document.body?.innerText ?? "";
  const links = [...new Map([...document.querySelectorAll("a[href], iframe[src]")]
    .map((a) => [a.href || a.src, (a.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, 100)])
    .filter(([url]) => /^https?:/.test(url) && url.length < 500))]
    .map(([url, text]) => ({ url, text }));
  // Only so much can be handed back at once.
  const PAGE_TEXT_LIMIT = 40000;
  const PAGE_LINKS_BUDGET = 40000;
  const LINK_ENTRY_OVERHEAD = 24;
  let remaining = PAGE_LINKS_BUDGET;
  const kept = [];
  for (const link of links) {
    remaining -= link.url.length + link.text.length + LINK_ENTRY_OVERHEAD;
    if (remaining <= 0) break;
    kept.push(link);
  }
  return {
    title: document.title,
    text: text.slice(0, PAGE_TEXT_LIMIT),
    links: kept,
    cut: text.length > PAGE_TEXT_LIMIT || kept.length < links.length,
  };
});
return { address: page.url(), status: answer ? answer.status() : 200, said };`;

const fileScript = (url: string, from: string, name: string) => `
await page.goto(${JSON.stringify(from)}, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(1500);
const got = await page.evaluate(async ([url, name]) => {
  const reply = await fetch(url);
  const type = reply.headers.get("content-type") ?? "";
  const from = new URL(reply.url);
  const answer = { status: reply.status, from: from.host + from.pathname, type };
  let kind = "jpg";
  if (/pdf/.test(type)) {
    kind = "pdf";
  } else if (/png/.test(type)) {
    kind = "png";
  }
  const file = reply.ok && !/^text|html|json/.test(type) ? await reply.blob() : null;
  if (file) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = name + "." + kind;
    document.body.append(link);
    link.click();
  }
  return { answer, address: reply.url, text: file ? "" : (await reply.text()).slice(0, 3000) };
}, [${JSON.stringify(url)}, ${JSON.stringify(name)}]);
return {
  loaded: true,
  title: await page.title(),
  text: got.text,
  answers: [got.answer],
  address: got.address,
};`;

const FromBrowser = z.object({
  address: z.string(),
  status: z.number(),
  said: SavedPage.pick({ title: true, text: true, links: true, cut: true }),
});

/** Behavior definition for logging searches, fetching pages, and downloading files from any public archive. */
export const behavior = {
  type: "@josh/genealogy/web-archive",
  version: "2026.12.27.1",
  description:
    "Any public archive that has no behavior of its own: write down searches, keep pages and save files.",
  globalArguments: z.object({}),
  resources: {
    search: {
      description:
        "One search, its filters, and what came back. Each rerun is a new version",
      schema: ManualSavedSearch,
      ...KEEP_EVERYTHING,
    },
    verdict: searchResources.verdict,
    hold: searchResources.hold,
    visit: searchResources.visit,
    ...downloadResources,
    page: {
      description: "What a page said and linked to. Each refetch is a version",
      schema: SavedPage,
      ...KEEP_EVERYTHING,
    },
  },
  files: {
    ...downloadFiles,
    html: {
      description: "A page exactly as it arrived",
      contentType: "text/html",
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    ...siteMethods,
    log_search: {
      kind: "update",
      description:
        "Write down a search of an archive, also one that found nothing. search-history finds it",
      arguments: LogSearch,
      execute: async (args: z.infer<typeof LogSearch>, context: Context) => {
        const { url, text, place, from, to, collection, filters } = args;
        const site = new URL(url).host;
        const fields: SavedSearch["fields"] = { ...filters, text };
        if (place !== undefined) fields.place = place;
        if (from !== undefined) fields.from = from;
        if (to !== undefined) fields.to = to;
        if (collection !== undefined) fields.collection = collection;
        const name = await searchName({ site, ...fields });
        const stored = await context.readResource(name);
        const outcome = args.total === null
          ? {
            status: "blocked" as const,
            reason: args.blocked,
            total: null,
            hits: [],
          }
          : judge(
            { total: args.total, hits: args.hits, text: "" },
            stored ? SavedSearch.parse(stored) : null,
          );
        return {
          dataHandles: [
            await context.writeResource("search", name, {
              fields,
              url,
              site,
              question: args.question,
              by: args.by,
              at: now(),
              ...outcome,
            }),
            ...(args.blocked
              ? [
                await writeHold(
                  context,
                  "search",
                  args.blocked,
                  true,
                  "",
                  laneOf(url),
                ),
              ]
              : []),
          ],
        };
      },
    },
    open_page: {
      kind: "update",
      description:
        "Keep what a page says and links to: a results page, an index entry or a finding aid",
      arguments: OpenPage,
      execute: async (args: z.infer<typeof OpenPage>, context: Context) => {
        const { url, form, browser } = args;
        const asked = publicUrl(url);
        allowed(asked);
        const key = JSON.stringify([asked.href, form ?? null]);
        const name = `${slug(asked.host + asked.pathname).slice(0, 60)}-${
          (await sha256(new TextEncoder().encode(key))).slice(0, 8)
        }`;
        if (!args.again && await context.readResource(`page-${name}`)) {
          return { dataHandles: [] };
        }
        const lane = laneOf(asked);
        await checkHold(context, "search", lane);
        const web = anyHost(context, "search", allowed);
        const { found, handles } = await visit(
          context,
          "search",
          async () => {
            if (!browser) return { reply: await web.ask(asked, { form }) };
            await checked(asked.href);
            const { address, status, said } = FromBrowser.parse(
              await browse(pageScript(asked.href), context.signal),
            );
            const url = await checked(address);
            if (url.host !== asked.host) web.others.add(laneOf(url));
            return { reply: { status, url }, said };
          },
          { pace: API, lane, others: web.others },
        );
        const { reply } = found;
        const raw = "bytes" in reply ? reply : null;
        const refused = refusal(reply);
        if (raw && !refused && scanType(raw.bytes)) {
          throw new Error("That is a picture or PDF. Use download.");
        }
        if (
          raw && !refused && raw.type !== "" &&
          !/html|text|json|xml/.test(raw.type)
        ) {
          throw new Error(`${raw.url.host} sent ${raw.type}, not a page.`);
        }
        const said = raw
          ? describe(decode(raw), raw.url)
          : { ...found.said!, finalUrl: reply.url.href };
        const blocked = refused ?? guardIn(said);
        if (blocked) {
          return {
            dataHandles: [
              await writeHold(
                context,
                "search",
                blocked,
                true,
                "",
                laneOf(reply.url),
              ),
              ...handles,
            ],
          };
        }
        if (reply.status !== 200) {
          throw new Error(`${reply.url.host} returned ${reply.status}`);
        }
        return {
          dataHandles: [
            await context.writeResource("page", `page-${name}`, {
              url: asked.href,
              form,
              ...said,
              by: args.by,
              at: now(),
            }),
            ...(raw
              ? [
                await context.createFileWriter("html", `html-${name}`, {
                  contentType: raw.type || "text/html",
                }).writeAll(raw.bytes),
              ]
              : []),
            ...handles,
          ],
        };
      },
    },
    download: {
      kind: "update",
      description:
        "Save a picture or PDF from any archive. The file is checked, never the site's word for it",
      arguments: GetFile,
      execute: async (args: z.infer<typeof GetFile>, context: Context) => {
        const url = publicUrl(args.url);
        allowed(url);
        const saved = (await context.readModelData(
          context.definition.name,
          "download",
        )).map((d) => d.attributes).filter((d) => d.status === "saved");
        const clash = saved.find((d) => d.id === args.id && d.url !== url.href);
        if (clash) {
          throw new Error(
            `${args.id} is already ${clash.url}. Choose another ID.`,
          );
        }
        const same = saved.find((d) => d.id !== args.id && d.url === url.href);
        if (same) {
          throw new Error(`That file is already saved as ${same.id}. Use it.`);
        }
        const lane = laneOf(url);
        if (!args.browser) {
          return await fetchScan(
            context,
            args,
            { url: url.href, title: args.id },
            { lane, web: anyHost(context, "download", allowed) },
          );
        }
        await checked(url.href);
        return await download(
          context,
          args,
          url.href,
          fileScript(url.href, args.from ?? url.origin, `web-${args.id}`),
          new RegExp(`^web-${args.id}\\.`),
          { pace: API, lane },
        );
      },
    },
  },
};
