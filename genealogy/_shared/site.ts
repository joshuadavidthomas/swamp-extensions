import { basename, extname, join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { browse, downloadsFolder } from "./browse.ts";
import {
  type Ask,
  laneOf,
  publicAddresses,
  publicUrl,
  refusal,
  session,
} from "./http.ts";
import {
  type Context,
  type Handle,
  KEEP_EVERYTHING,
  now,
  sha256,
  slug,
  statOrNull,
} from "./runtime.ts";
import { scanType } from "./scan.ts";
import { guardOn } from "./html.ts";
import { blockIn, judge, Page, reusable, SavedSearch } from "./saved_search.ts";

/** Arguments every site's search takes. */
export const asking = {
  question: z.string().optional().describe("The question this is for"),
  by: z.string().describe("Who is searching"),
  again: z.boolean().default(false).describe(
    "Search even if a saved one is fresh",
  ),
};
export const upTo = (most: number, usual = 50) =>
  z.number().int().min(1).max(most).default(usual).describe(
    "Stop after about this many. Narrow the search rather than raise it",
  );
export const Year = z.number().int().min(1400).max(2100);

const Mark = z.object({
  id: z.string().describe("The result's ID"),
  verdict: z.enum(["ours", "not_ours", "unsure"]),
  note: z.string().min(1).describe("Why"),
  by: z.string(),
});
const Verdict = Mark.extend({ at: z.string() });
const MarkBatch = z.object({
  marks: z.array(z.object({
    id: z.string().describe("The result's ID"),
    verdict: z.enum(["ours", "not_ours", "unsure"]),
    note: z.string().min(1).describe("Why"),
  })).min(1),
  by: z.string(),
});

function saveMark(context: Context, mark: z.infer<typeof Mark>) {
  return context.writeResource("verdict", `verdict-${slug(mark.id)}`, {
    ...mark,
    at: now(),
  });
}

const Hold = z.object({
  until: z.string(),
  minutes: z.number(),
  reason: z.string(),
  told: z.boolean().default(true).describe("The site said so. False: a guess"),
  at: z.string(),
});
type Hold = z.infer<typeof Hold>;
/** A site can limit downloads while its search still works. */
type Held = "search" | "download";
/**
 * Some behaviors cover more than one host. Each host is a lane with its own rests
 * and holds, so one that refuses us doesn't stop the others.
 */
const inLane = (name: string, lane?: string) => lane ? `${name}-${lane}` : name;

/**
 * Start short. Double it each time the site still says no, up to 4 hours. Once
 * something has been saved again, a new refusal starts over.
 */
export function holdMinutes(
  last: Hold | null,
  at: Date,
  lastSaved = "",
): number {
  const recent = last && lastSaved < last.at &&
    at.getTime() - Date.parse(last.until) < 2 * 3_600_000;
  return recent ? Math.min(Math.max(last.minutes * 2, 5), 240) : 5;
}

const ClearHold = z.object({
  what: z.enum(["search", "download"]),
  host: z.string().optional().describe(
    "For a behavior that covers several hosts: the one named in the hold",
  ),
  reason: z.string().min(1).describe("What was fixed"),
});

const Visit = z.object({ until: z.string() });

const Answer = z.object({
  status: z.number().nullable().describe("Null when no answer came"),
  from: z.string().describe("Host and path, without the query"),
  type: z.string().default(""),
});
export type Answer = z.infer<typeof Answer>;

const DownloadBase = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  by: z.string(),
  at: z.string(),
  status: z.enum(["saved", "refused"]),
  reason: z.string().optional(),
  sha256: z.string().optional(),
});

export const HttpDownload = DownloadBase.extend({
  sameAs: z.string().optional().describe(
    "The ID of an earlier download that is the very same file",
  ),
});
export type HttpDownload = z.infer<typeof HttpDownload>;

export const BrowserDownload = DownloadBase.extend({
  path: z.string().optional().describe(
    "Original download path captured before ingesting into Swamp",
  ),
  answers: z.array(Answer).optional().describe(
    "What the site answered after the button was pressed, when no file came",
  ),
});
export type BrowserDownload = z.infer<typeof BrowserDownload>;

export const Download = BrowserDownload.extend({
  sameAs: z.string().optional().describe(
    "The ID of an earlier download that is the very same file",
  ),
});
type Download = z.infer<typeof Download>;

const CacheHit = z.object({
  search: z.string(),
  at: z.string(),
});

export const searchResources = {
  search: {
    description:
      "One search, its filters, and what came back. Each rerun is a new version",
    schema: SavedSearch,
    ...KEEP_EVERYTHING,
  },
  cacheHit: {
    description: "Most recent saved search reused without re-querying the site",
    schema: CacheHit,
    lifetime: "infinite" as const,
    garbageCollection: 1,
  },
  verdict: {
    description: "What we made of one result",
    schema: Verdict,
    ...KEEP_EVERYTHING,
  },
  hold: {
    description: "Pause searching or downloading here until then",
    schema: Hold,
    ...KEEP_EVERYTHING,
  },
  visit: {
    description: "When the site has rested enough for the next request",
    schema: Visit,
    lifetime: "infinite" as const,
    garbageCollection: 1,
  },
};
const downloadSpec = (schema: z.ZodType) => ({
  description: "One download, or the refusal we got",
  schema,
  ...KEEP_EVERYTHING,
});
export const httpDownloadResources = {
  download: downloadSpec(HttpDownload),
};
export const browserDownloadResources = {
  download: downloadSpec(BrowserDownload),
  rest: {
    description: "Our own gap between downloads. The site refused nothing",
    schema: Visit,
    lifetime: "infinite" as const,
    garbageCollection: 5,
  },
};
export const downloadResources = {
  download: downloadSpec(Download),
};
export const downloadFiles = {
  scan: {
    description: "The file exactly as it arrived",
    contentType: "image/jpeg",
    ...KEEP_EVERYTHING,
  },
};

/** Seconds to leave a site alone after each request. */
type Pace = Record<Held, number>;
export const BROWSER: Pace = { search: 2, download: 8 };
export const API: Pace = { search: 2, download: 5 };

export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, stop) => {
    signal.throwIfAborted();
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      stop(signal.reason);
    }, { once: true });
  });

/** Wait until a host has had its rest. */
async function rested<G>(context: Context<G>, lane?: string) {
  const last = await context.readResource(inLane("visit", lane));
  if (!last) return;
  const { until } = Visit.parse(last);
  await sleep(Date.parse(until) - Date.now(), context.signal);
}

/** Any page on the web, with every host's own holds and rests kept to. */
export type Web = {
  ask: Ask;
  /** Hosts that redirects led to. They get their rest too. */
  others: Set<string>;
};
export function anyHost<G>(
  context: Context<G>,
  what: Held,
  allowed: (url: URL) => void,
): Web {
  const others = new Set<string>();
  const ask = session(context.signal, async (url) => {
    allowed(url);
    const lane = laneOf(url);
    await checkHold(context, what, lane);
    await rested(context, lane);
    others.add(lane);
  });
  return { ask, others };
}

/**
 * Ask the site for something once it has had its rest. Swamp runs one method of
 * a behavior at a time, so the queue and any number of agents share one line.
 * Give `another` when this run goes on to ask for more.
 */
export async function visit<G, T>(
  context: Context<G>,
  what: Held,
  ask: () => Promise<T>,
  { pace = BROWSER, another = false, lane, others = new Set() }: {
    pace?: Pace;
    another?: boolean;
    lane?: string;
    others?: Set<string>;
  } = {},
): Promise<{ found: T; handles: Handle[] }> {
  await rested(context, lane);
  // Uneven gaps are kinder to a site than a steady drumbeat.
  const rest = pace[what] * (1 + Math.random()) * 1000;
  let found: T;
  try {
    found = await ask();
  } catch (error) {
    // A run that fails may save nothing, so rest now.
    await sleep(rest, context.signal);
    throw error;
  }
  if (another) {
    await sleep(rest, context.signal);
    return { found, handles: [] };
  }
  const until = new Date(Date.now() + rest).toISOString();
  return {
    found,
    handles: await Promise.all(
      [...new Set([lane, ...others])].map((l) =>
        context.writeResource("visit", inLane("visit", l), { until })
      ),
    ),
  };
}

/**
 * When a site that allows so many downloads an hour takes the next one. Refused
 * tries count too. Null: now.
 */
export function nextAllowed(
  tries: string[],
  perHour: number,
  at: Date,
): string | null {
  const oldest = [...tries].sort().at(-perHour);
  if (!oldest) return null;
  const until = Date.parse(oldest) + 3_600_000;
  return until > at.getTime() ? new Date(until).toISOString() : null;
}

async function readHold<G>(context: Context<G>, what: Held, lane?: string) {
  const stored = await context.readResource(inLane(`hold-${what}`, lane));
  return stored ? Hold.parse(stored) : null;
}
export async function checkHold<G>(
  context: Context<G>,
  what: Held,
  lane?: string,
) {
  const hold = await readHold(context, what, lane);
  if (hold && hold.until > now()) {
    throw new Error(
      `No ${what} here until ${hold.until}. ${hold.reason}. If that is fixed, run clear_hold${
        lane ? ` with host ${lane}` : ""
      }.`,
    );
  }
  const rest = await context.readResource(inLane(`rest-${what}`, lane));
  if (rest && Visit.parse(rest).until > now()) {
    throw new Error(
      `No ${what} here until ${rest.until}. We space them out. The queue waits for you.`,
    );
  }
}
export async function writeHold<G>(
  context: Context<G>,
  what: Held,
  reason: string,
  told = true,
  lastSaved = "",
  lane?: string,
) {
  const last = await readHold(context, what, lane);
  const minutes = holdMinutes(last, new Date(), lastSaved);
  return await context.writeResource("hold", inLane(`hold-${what}`, lane), {
    until: new Date(Date.now() + minutes * 60_000).toISOString(),
    minutes,
    reason,
    told,
    at: now(),
  });
}

/** The earlier download that turned out to be this very file, if any. */
async function twin<G>(context: Context<G>, id: string, digest: string) {
  const all = await context.readModelData(context.definition.name, "download");
  return all.map((d) => d.attributes).find((d) =>
    d.id !== id && d.status === "saved" && d.sha256 === digest
  )?.id as string | undefined;
}

type ScanSource = { url: string | URL; title: string };

/**
 * Save a scan the site hands out by plain address, with no browser. `find` is for
 * a site whose record has to be opened first to learn where its picture is.
 */
export async function fetchScan<G>(
  context: Context<G>,
  { id, by }: { id: string; by: string },
  { url, title, find }: {
    url: string;
    title: string;
    find?: (ask: Ask) => Promise<ScanSource>;
  },
  { lane, web }: { lane?: string; web?: Web } = {},
) {
  const name = `download-${slug(id)}`;
  if ((await context.readResource(name))?.status === "saved") {
    return { dataHandles: [] };
  }
  await checkHold(context, "download", lane);
  const { found, handles } = await visit(
    context,
    "download",
    async () => {
      const ask = web?.ask ?? session(context.signal);
      let file: ScanSource = { url, title };
      try {
        if (find) file = await find(ask);
      } catch (error) {
        const blocked = blockIn(String(error));
        // Anything else is a mistake or a bad connection, not an answer.
        if (!blocked) throw error;
        return { file, blocked };
      }
      return { file, reply: await ask(file.url, { seconds: 120 }) };
    },
    { pace: API, lane, others: web?.others },
  );
  const save = (rest: Partial<HttpDownload>) =>
    context.writeResource("download", name, {
      id,
      url: String(found.file.url),
      title: found.file.title,
      by,
      at: now(),
      ...rest,
    });
  const { reply } = found;
  const kind = reply?.status === 200 ? scanType(reply.bytes) : null;
  if (reply && kind) {
    const digest = await sha256(reply.bytes);
    return {
      dataHandles: [
        await context.createFileWriter("scan", `scan-${slug(id)}`, {
          contentType: kind.contentType,
        }).writeAll(reply.bytes),
        await save({
          status: "saved",
          sha256: digest,
          sameAs: await twin(context, id, digest),
        }),
        ...handles,
      ],
    };
  }
  // A page that asks for a check or a sign-in can come with a good status.
  const refused = found.blocked ?? (reply && (refusal(reply) ??
    (/html/i.test(reply.type)
      ? guardOn(new TextDecoder().decode(reply.bytes))
      : null)));
  const reason = refused ??
    (reply!.status === 200
      ? `What arrived was not a picture or PDF, but ${
        reply!.type || "something unnamed"
      }`
      : `The site answered ${reply!.status}`);
  // Whoever refused is the one to leave alone, even after a redirect.
  const refuser = web && reply ? laneOf(reply.url) : lane;
  return {
    dataHandles: [
      await save({ status: "refused", reason }),
      ...handles,
      ...(refused
        ? [await writeHold(context, "download", refused, true, "", refuser)]
        : []),
    ],
  };
}

/** Different filters or quote marks make a different search. */
export async function searchName(
  fields: SavedSearch["fields"],
): Promise<string> {
  const text = JSON.stringify(Object.entries(fields).sort());
  const digest = await sha256(new TextEncoder().encode(text));
  return `search-${slug(Object.values(fields).join(" "))}-${
    digest.slice(0, 6)
  }`;
}

/** Return the saved search if it is fresh. Otherwise run it and save it. */
export async function search<G>(
  context: Context<G>,
  { by, question, again, limit }: {
    by: string;
    question?: string;
    again: boolean;
    limit?: number;
  },
  filters: Record<string, string | number | undefined>,
  url: URL,
  fetchPage: () => Promise<unknown>,
  pace?: Pace,
  lane?: string,
) {
  const fields: SavedSearch["fields"] = {};
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) fields[key] = value;
  }
  const name = await searchName(fields);
  const stored = await context.readResource(name);
  const last = stored ? SavedSearch.parse(stored) : null;
  if (!again && reusable(last, new Date(), limit)) {
    return {
      dataHandles: [
        await context.writeResource("cacheHit", `cache-hit-${name}`, {
          search: name,
          at: now(),
        }),
      ],
    };
  }
  await checkHold(context, "search", lane);
  let page: Page;
  let visited: Handle[] = [];
  try {
    const { found, handles } = await visit(context, "search", fetchPage, {
      pace,
      lane,
    });
    visited = handles;
    page = Page.parse(found);
  } catch (error) {
    // A failure is worth knowing about later, so it is saved too.
    page = { total: null, hits: [], text: String(error) };
  }
  const outcome = judge(page, last);
  const handles = [
    ...visited,
    await context.writeResource("search", name, {
      fields,
      url: url.href,
      question,
      by,
      at: now(),
      ...outcome,
    }),
  ];
  if (outcome.status === "blocked") {
    handles.push(
      await writeHold(context, "search", outcome.reason!, true, "", lane),
    );
  }
  return { dataHandles: handles };
}

export const siteMethods = {
  mark: {
    kind: "update",
    description: "Say whether a result is ours, so nobody checks it twice",
    arguments: Mark,
    execute: async (args: z.infer<typeof Mark>, context: Context) => ({
      dataHandles: [await saveMark(context, args)],
    }),
  },
  mark_batch: {
    kind: "update",
    description: "Mark many results in one run under a single site lock",
    arguments: MarkBatch,
    execute: async (
      { marks, by }: z.infer<typeof MarkBatch>,
      context: Context,
    ) => {
      if (new Set(marks.map((m) => slug(m.id))).size !== marks.length) {
        throw new Error(
          "Each verdict must have a distinct result ID after slugging.",
        );
      }
      const dataHandles = [];
      for (const mark of marks) {
        dataHandles.push(await saveMark(context, { ...mark, by }));
      }
      return { dataHandles };
    },
  },
  clear_hold: {
    kind: "update",
    description: "Use the site again after a sign-in or limit is sorted out",
    arguments: ClearHold,
    execute: async (args: z.infer<typeof ClearHold>, context: Context) => ({
      dataHandles: [
        await context.writeResource(
          "hold",
          inLane(
            `hold-${args.what}`,
            args.host?.replaceAll(".", "_").replaceAll(":", "__"),
          ),
          {
            until: now(),
            minutes: 0,
            reason: args.reason,
            at: now(),
          },
        ),
      ],
    }),
  },
};

const POLL_INTERVAL_MS = 500;
const START_WAIT_MS = 10_000;
const FINISH_WAIT_MS = 120_000;
const DOWNLOAD_LOCK_STALE_MS = 150_000;
const DOWNLOAD_LOCK_POLL_MS = 200;
const SCAN_EXT = /^\.(jpe?g|png|pdf)$/i;

export type DownloadEntry = { size: number; mtimeMs: number };
export type DownloadSnapshot = Map<string, DownloadEntry>;

const lockDir = () =>
  Deno.env.get("TMPDIR") || Deno.env.get("TEMP") || Deno.env.get("TMP") ||
  "/tmp";

async function downloadLockPath(folder: string): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(folder));
  return join(lockDir(), `genealogy-download-${digest.slice(0, 16)}.lock`);
}

async function removeFileIfPresent(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function tryAcquireLock(
  lockPath: string,
  token: string,
  staleMs: number,
): Promise<boolean> {
  try {
    const file = await Deno.open(lockPath, { write: true, createNew: true });
    try {
      await file.write(new TextEncoder().encode(token));
    } finally {
      file.close();
    }
    return true;
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    const info = await statOrNull(lockPath);
    const age = info ? Date.now() - (info.mtime?.getTime() ?? 0) : 0;
    if (info && age >= staleMs) await removeFileIfPresent(lockPath);
    return false;
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    if (await Deno.readTextFile(lockPath) === token) {
      await removeFileIfPresent(lockPath);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * Serialize the browser download click -> file-arrival window across sites
 * sharing the same downloads folder. Recovers stale locks after `staleMs`.
 */
export async function withDownloadLock<T>(
  folder: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
  {
    staleMs = DOWNLOAD_LOCK_STALE_MS,
    pollMs = DOWNLOAD_LOCK_POLL_MS,
  }: { staleMs?: number; pollMs?: number } = {},
): Promise<T> {
  const lockPath = await downloadLockPath(folder);
  const token = crypto.randomUUID();
  while (!await tryAcquireLock(lockPath, token, staleMs)) {
    await sleep(pollMs, signal);
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockPath, token);
  }
}

/** Record existing pictures and PDFs in a downloads folder before clicking Download. */
export async function snapshotDownloads(
  folder: string,
): Promise<DownloadSnapshot> {
  const entries: DownloadSnapshot = new Map();
  for await (const { name, isFile } of Deno.readDir(folder)) {
    if (!isFile || !SCAN_EXT.test(extname(name))) continue;
    const info = await statOrNull(join(folder, name));
    if (!info) continue;
    entries.set(name, {
      size: info.size,
      mtimeMs: info.mtime?.getTime() ?? 0,
    });
  }
  return entries;
}

/**
 * Finished non-empty pictures and PDFs that appeared or changed in `folder`
 * since `before` was taken.
 */
export async function arrivals(
  folder: string,
  before: DownloadSnapshot,
): Promise<string[]> {
  const after = await snapshotDownloads(folder);
  const found: string[] = [];
  for (const [name, entry] of after) {
    if (entry.size === 0) continue;
    const prior = before.get(name);
    if (
      !prior || prior.size !== entry.size || prior.mtimeMs !== entry.mtimeMs
    ) {
      found.push(join(folder, name));
    }
  }
  return found.sort();
}

const partly = async (folder: string, since: number) => {
  for await (const { name } of Deno.readDir(folder)) {
    if (extname(name) !== ".crdownload") continue;
    const info = await statOrNull(join(folder, name));
    if ((info?.mtime?.getTime() ?? 0) >= since) return true;
  }
  return false;
};
/** Ten seconds for a file to turn up, or two minutes once one has started. */
async function waitForFile(
  folder: string,
  before: DownloadSnapshot,
  since: number,
  signal: AbortSignal,
) {
  const maxPolls = FINISH_WAIT_MS / POLL_INTERVAL_MS;
  const startWaitPolls = START_WAIT_MS / POLL_INTERVAL_MS;
  for (let i = 0; i < maxPolls; i++) {
    const files = await arrivals(folder, before);
    if (files.length > 0) return files;
    if (i >= startWaitPolls && !await partly(folder, since - 1000)) break;
    await sleep(POLL_INTERVAL_MS, signal);
  }
  return [];
}

const NOTHING = "No file arrived";
const FORBIDDEN_REFUSAL = "The site refused with 403 from ";

const latestOtherDownload = (
  id: string,
  earlier: Download[],
): Download | undefined =>
  earlier.filter((d) => d.id !== id)
    .sort((a, b) => a.at.localeCompare(b.at)).at(-1);

/**
 * One missing file may be a bad page. Two different ones in a row look like a
 * site that refuses without saying so.
 */
export function silentRefusal(id: string, earlier: Download[]): boolean {
  return latestOtherDownload(id, earlier)?.reason === NOTHING;
}

/**
 * One 403 on a loaded page is often an affiliate/contract-restricted film.
 * Two different images in a row getting 403 looks like a site-wide block.
 */
export function repeatedForbidden(id: string, earlier: Download[]): boolean {
  return latestOtherDownload(id, earlier)?.reason?.startsWith(
    FORBIDDEN_REFUSAL,
  ) ?? false;
}

function downloadHold(
  id: string,
  limit: string | null,
  reason: string,
  earlier: Download[],
): { reason: string; told: boolean } | null {
  if (limit) {
    if (limit.startsWith(FORBIDDEN_REFUSAL)) {
      return repeatedForbidden(id, earlier)
        ? { reason: limit, told: false }
        : null;
    }
    return { reason: limit, told: true };
  }
  if (reason === NOTHING && silentRefusal(id, earlier)) {
    return { reason: "Two files in a row never arrived", told: false };
  }
  return null;
}

/** Why the site sent no file, when its answers say so. */
export function refusalIn(answers: Answer[]): string | null {
  const said = (...codes: number[]) =>
    answers.find((a) => a.status !== null && codes.includes(a.status));
  const signedOut = said(401);
  if (signedOut) {
    return `The site wants a new sign-in: 401 from ${signedOut.from}`;
  }
  const refused = said(429, 403);
  return refused
    ? `The site refused with ${refused.status} from ${refused.from}`
    : null;
}

function restUntil(
  earlier: Download[],
  gap?: number,
  perHour?: number,
): string | null {
  if (gap) return new Date(Date.now() + gap * 60_000).toISOString();
  if (perHour) {
    return nextAllowed(
      [...earlier.map((d) => d.at), now()],
      perHour,
      new Date(),
    );
  }
  return null;
}

function detectLimit(
  files: string[],
  locked: string | null,
  loaded: boolean,
  text: string,
  answers: Answer[],
): string | null {
  if (files.length > 0 || locked) return null;
  if (loaded) {
    return /rate limit|too many (?:requests|downloads)/i.exec(text)?.[0] ??
      refusalIn(answers);
  }
  return blockIn(text);
}

function refusalReason(
  limit: string | null,
  files: string[],
  locked: string | null,
): string {
  if (limit) return limit;
  if (files.length > 1) {
    return `${files.length} files arrived at once. Look in ${downloadsFolder()}`;
  }
  if (files.length === 1) return "What arrived was not a picture or PDF";
  if (locked) return `This page can't be downloaded here: ${locked}`;
  return NOTHING;
}

/**
 * Press the site's own download button once. It counts only if a real file
 * arrives, whatever the site says. The script returns
 * { loaded, title, text }, and can add `answers` and `locked`, the site's words
 * for a page it lets nobody download here. `gap` is how many minutes to leave
 * between downloads, and `perHour` how many a site allows. Neither holds up
 * searches.
 */
type CapturedDownload = {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  isNew: boolean;
};

async function captureDownload(script: string, signal: AbortSignal): Promise<{
  found: unknown;
  files: string[];
  captured: CapturedDownload | null;
}> {
  const folder = downloadsFolder();
  return await withDownloadLock(folder, signal, async () => {
    const before = await snapshotDownloads(folder);
    const started = Date.now();
    let files: string[] = [];
    const found = await browse(script, signal, async () => {
      files = await waitForFile(folder, before, started, signal);
    });
    const captured = files.length === 1
      ? {
        path: files[0],
        bytes: await Deno.readFile(files[0]),
        isNew: !before.has(basename(files[0])),
      }
      : null;
    return { found, files, captured };
  });
}

export async function download(
  context: Context,
  { id, by }: { id: string; by: string },
  url: string,
  script: string,
  { pace, lane, gap, perHour }: {
    pace?: Pace;
    lane?: string;
    gap?: number;
    perHour?: number;
  } = {},
) {
  const name = `download-${slug(id)}`;
  if ((await context.readResource(name))?.status === "saved") {
    return { dataHandles: [] };
  }
  await checkHold(context, "download", lane);
  const { found: ran, handles } = await visit(
    context,
    "download",
    () => captureDownload(script, context.signal),
    { pace, lane },
  );
  const { found, files, captured } = ran;
  const { loaded, title, text, answers, locked, address } = z.object({
    loaded: z.boolean().describe("The page and its download button appeared"),
    title: z.string(),
    text: z.string(),
    answers: z.array(Answer).default([]),
    locked: z.string().nullable().default(null),
    address: z.string().optional().describe("Where the browser ended up"),
  }).parse(found);
  if (address) await publicAddresses(publicUrl(address).hostname);
  const earlier = (await context.readModelData(
    context.definition.name,
    "download",
  )).map((d) => Download.parse(d.attributes)).filter((d) =>
    !lane || laneOf(d.url) === laneOf(url)
  );
  const until = locked ? null : restUntil(earlier, gap, perHour);
  if (until) {
    handles.push(
      await context.writeResource("rest", inLane("rest-download", lane), {
        until,
      }),
    );
  }
  const save = (rest: Partial<BrowserDownload>) =>
    context.writeResource("download", name, {
      id,
      url,
      title,
      by,
      at: now(),
      ...rest,
    });
  if (captured) {
    const { path, bytes, isNew } = captured;
    const kind = scanType(bytes);
    if (kind) {
      const dataHandles = [
        await context.createFileWriter("scan", `scan-${slug(id)}`, {
          contentType: kind.contentType,
        }).writeAll(bytes),
        await save({
          status: "saved",
          path,
          sha256: await sha256(bytes),
        }),
        ...handles,
      ];
      if (isNew) await removeFileIfPresent(path);
      return { dataHandles };
    }
  }
  // A page that loaded shows old newsprint, which can say anything.
  const limit = detectLimit(files, locked, loaded, text, answers);
  const reason = refusalReason(limit, files, locked);
  const hold = downloadHold(id, limit, reason, earlier);
  const refused: Partial<BrowserDownload> = { status: "refused", reason };
  if (answers.length > 0) refused.answers = answers;
  const lastSaved = earlier
    .filter((d) => d.status === "saved")
    .reduce((max, d) => (d.at > max ? d.at : max), "");
  return {
    dataHandles: [
      await save(refused),
      ...handles,
      ...(hold
        ? [
          await writeHold(
            context,
            "download",
            hold.reason,
            hold.told,
            lastSaved,
            lane,
          ),
        ]
        : []),
    ],
  };
}
