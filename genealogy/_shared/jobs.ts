import { z } from "npm:zod@4";
import { OFFLINE } from "./browse.ts";
import { Citation, MayBeAbout } from "./record_rules.ts";
import {
  JsonObject,
  type JsonRecord,
  JsonValueSchema,
  type StoredRecord,
} from "./runtime.ts";
import { BUILTIN_SITES, laneForJob, type SiteEntry } from "./site_registry.ts";
import { decodeStoredDate, decodeStoredPlace } from "./storage.ts";

/** As they were given. What can't be read is kept as words, and holds up nothing. */
const Words = z.union([
  z.string(),
  z.object({ raw: z.string() }).catchall(JsonValueSchema.optional()),
]);
/** Turn a finished download into a record. Leave out what we don't know. */
export const FileAs = Citation.omit({ form: true }).extend({
  date: Words.transform(decodeStoredDate).optional(),
  place: Words.transform(decodeStoredPlace).optional(),
  record: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe(
    "Name for the new record, such as will-1820",
  ),
  mayBeAbout: MayBeAbout.shape.people.optional().describe(
    "IDs of the people it may be about, so it shows on their pages. Never evidence",
  ),
  read: z.boolean().optional().describe(
    "Give false to only store it. Then it is read once a claim cites it",
  ),
});
export type FileAs = z.infer<typeof FileAs>;

export const Job = z.object({
  id: z.string(),
  site: z.string(),
  method: z.string(),
  arguments: JsonObject,
  questions: z.array(z.string()).default([]).describe("Who is waiting for it"),
  fileAs: FileAs.optional(),
  urgent: z.boolean(),
  by: z.string(),
  at: z.string(),
});
export type Job = z.infer<typeof Job>;

export const State = z.object({
  job: z.string(),
  status: z.enum(["waiting", "done", "gave_up"]),
  tries: z.number(),
  notBefore: z.string().nullable(),
  note: z.string().describe("What came back, or why it is waiting"),
  result: z.string().nullable().describe("Name of the data the site saved"),
  at: z.string(),
});
export type State = z.infer<typeof State>;

const MAX_BATCH_ERRORS = 10;

/** Summary of one runner or reader batch, distinguishing idle, deferred, partial, and total failure. */
export const RunSummary = z.object({
  status: z.enum(["idle", "ok", "deferred", "partial", "failed"]),
  attempted: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  deferred: z.number().int().min(0),
  failed: z.number().int().min(0),
  errors: z.array(z.string()),
  errorsTruncated: z.boolean(),
  at: z.string(),
});
export type RunSummary = z.infer<typeof RunSummary>;

function batchStatus(
  attempted: number,
  succeeded: number,
  deferred: number,
  failed: number,
): RunSummary["status"] {
  if (attempted === 0) return "idle";
  if (failed === 0) {
    return deferred > 0 && succeeded === 0 ? "deferred" : "ok";
  }
  return succeeded > 0 ? "partial" : "failed";
}

/** Classify one runner or reader batch into an observable summary. */
export function summarizeBatch(counts: {
  attempted: number;
  succeeded: number;
  deferred: number;
  failed: number;
  errors: string[];
  at: string;
}): RunSummary {
  const { attempted, succeeded, deferred, failed } = counts;
  const status = batchStatus(attempted, succeeded, deferred, failed);
  const errors = [...new Set(counts.errors)];
  return {
    status,
    attempted,
    succeeded,
    deferred,
    failed,
    errors: errors.slice(0, MAX_BATCH_ERRORS),
    errorsTruncated: errors.length > MAX_BATCH_ERRORS,
    at: counts.at,
  };
}

export const MAX_TRIES = 5;
const isOffline = (error: string) => error.includes(OFFLINE);
const OFFLINE_MINUTES = 10;
/** 2, 4, 8, then 16 minutes. */
export const backoffMinutes = (tries: number) => 2 ** tries;

/**
 * Downloads can be paused while searches carry on, and the reverse. A site that
 * covers several hosts pauses each by itself.
 */
export function heldBy(job: Job, site?: SiteEntry): string {
  const what = job.method === "download" ? "download" : "search";
  const lane = laneForJob(site ?? BUILTIN_SITES[job.site], job);
  return lane ? `${what}-${lane}` : what;
}

/**
 * What makes two jobs the same. Who asked, for which question, and how many
 * results they want don't change what is being looked for.
 */
export const sameWork = (method: string, args: JsonRecord) =>
  JSON.stringify([
    method,
    Object.entries(args)
      .filter(([k]) => !["by", "question", "limit"].includes(k)).sort(),
  ]);

/** Ask for a job again. One still waiting keeps its place and its tries. */
export function combine(asked: Job, known: Job, waiting: boolean): Job {
  const most = Math.max(
    Number(asked.arguments.limit ?? 0),
    Number(known.arguments.limit ?? 0),
  );
  const base = waiting ? known : asked;
  const args: JsonRecord = { ...base.arguments };
  if (most > 0) args.limit = most;
  return {
    ...base,
    arguments: args,
    questions: [...new Set([...known.questions, ...asked.questions])],
    // One scan makes one record, so the first name given stands.
    fileAs: known.fileAs ?? asked.fileAs,
    urgent: asked.urgent || waiting && known.urgent,
  };
}

export type Ran =
  | { ok: true; saved: StoredRecord[] }
  | { ok: false; error: string };

/** Work out what a run means for the job. */
export function settle(
  job: Job,
  before: State | null,
  ran: Ran,
  at: Date,
): State {
  const state = (over: Partial<State>): State => ({
    job: job.id,
    status: "waiting",
    tries: before?.tries ?? 0,
    notBefore: null,
    note: "",
    result: null,
    at: at.toISOString(),
    ...over,
  });
  const again = (note: string, result: string | null) => {
    const tries = (before?.tries ?? 0) + 1;
    return tries >= MAX_TRIES
      ? state({ status: "gave_up", tries, note, result })
      : state({
        tries,
        note,
        result,
        notBefore: new Date(at.getTime() + backoffMinutes(tries) * 60_000)
          .toISOString(),
      });
  };
  // Every job would fail while the browser is closed, so it costs no try.
  const offline = (result: string | null) =>
    state({
      note: "The browser isn't connected",
      result,
      notBefore: new Date(at.getTime() + OFFLINE_MINUTES * 60_000)
        .toISOString(),
    });
  if (!ran.ok) {
    return isOffline(ran.error) ? offline(null) : again(ran.error, null);
  }

  const hold = ran.saved.find((r) => r.specName === "hold");
  const cached = ran.saved.find((r) => r.specName === "cacheHit");
  if (cached && !hold) {
    return state({
      status: "done",
      tries: before?.tries ?? 0,
      result: String(cached.attributes.search),
      note: "already saved",
    });
  }
  // A place looked up on the way isn't what the job was for.
  const main = ran.saved.find((r) =>
    !["hold", "place", "rest", "visit", "cacheHit"].includes(r.specName)
  );
  const { status, reason, hits, total } = main?.attributes ?? {};
  if (hold?.attributes.told === false) {
    // Only our guess, so it still costs a try. A bad page can't wait forever.
    const next = again(String(hold.attributes.reason), main?.name ?? null);
    const until = String(hold.attributes.until);
    return next.notBefore ? { ...next, notBefore: until } : next;
  }
  if (hold) {
    // The site said no. That is not the job's fault, so it costs no try.
    return state({
      note: String(hold.attributes.reason),
      notBefore: String(hold.attributes.until),
      result: main?.name ?? null,
    });
  }
  if (status === "failed" || status === "refused" || status === "blocked") {
    const why = String(reason ?? status);
    if (isOffline(why)) return offline(main!.name);
    if (why.startsWith("This page can't be downloaded here:")) {
      return state({
        status: "gave_up",
        tries: (before?.tries ?? 0) + 1,
        note: why,
        result: main!.name,
      });
    }
    return again(why, main!.name);
  }
  let note: string;
  if (Array.isArray(hits)) note = `${status}: ${hits.length} of ${total} saved`;
  else note = main ? "saved" : "already saved";
  return state({
    status: "done",
    tries: (before?.tries ?? 0) + 1,
    note,
    result: main?.name ?? null,
  });
}

/** A job added again after it finished starts over. */
export const current = (job: Job, state: State | undefined) =>
  state && state.at >= job.at ? state : null;

export const finished = (state: State | null) =>
  state !== null && state.status !== "waiting";

/** Until when each is paused: search, download, or either at one host. */
export type Holds = Record<string, string>;

/** When this job may run: its own wait, or the site's pause if that is longer. */
export function dueAt(
  job: Job,
  state: State | null,
  holds: Holds,
  site?: SiteEntry,
): string {
  const mine = state?.notBefore ?? "";
  const siteHold = holds[heldBy(job, site)] ?? "";
  return mine > siteHold ? mine : siteHold;
}

const flag = (value: boolean) => (value ? 1 : 0);

/**
 * What to run now. What has failed least goes first, so one bad page can't use up
 * every turn after a pause. Then urgent, then first come, first served.
 */
export function nextUp(
  jobs: Job[],
  states: Map<string, State>,
  holds: Holds,
  at: Date,
  site?: SiteEntry,
): Job | null {
  const tries = (job: Job) => current(job, states.get(job.id))?.tries ?? 0;
  return jobs.filter((job) => {
    const state = current(job, states.get(job.id));
    return !finished(state) &&
      dueAt(job, state, holds, site) <= at.toISOString();
  }).sort((a, b) =>
    tries(a) - tries(b) || flag(b.urgent) - flag(a.urgent) ||
    a.at.localeCompare(b.at) ||
    a.id.localeCompare(b.id)
  )[0] ?? null;
}
