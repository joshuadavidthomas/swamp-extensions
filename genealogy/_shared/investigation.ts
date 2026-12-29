import { z } from "npm:zod@4";
import { all, type Context, one, type StoredRecord } from "./runtime.ts";
import {
  current,
  dueAt,
  finished,
  heldBy,
  type Job,
  type State,
} from "./jobs.ts";
import { readDeskSettings } from "./desk_settings.ts";
import { openHandouts } from "./handouts.ts";
import {
  currentFiling,
  loadFilings,
  loadHolds,
  loadSitePauses,
  loadStates,
} from "./queue_data.ts";
import { resolveSites } from "./site_registry.ts";
import {
  currentReadings,
  readingsLeft,
  standingOf,
  UNCOMPARED,
  unreadSince,
} from "./record_rules.ts";

export const Investigation = z.object({
  mainThread: z.string().describe("Where the owner is talking"),
  childThread: z.string().describe(
    "How to reach the investigator, in whatever form the notifier takes",
  ),
  round: z.number().int(),
  maxRounds: z.number().int().min(1).max(50).default(6),
  reservationId: z.string().optional(),
  waitingFor: z.array(z.string()).describe("Job IDs. Empty: not waiting"),
  assignedAt: z.string().optional(),
  reportedSearches: z.record(z.string(), z.string()).optional().describe(
    "Last completion reported for each search during this assignment",
  ),
  lastWake: z.object({
    moreComing: z.boolean().optional(),
    at: z.string(),
    to: z.enum(["investigator", "main", "nobody"]).describe(
      "nobody: results are in, and nobody has been told",
    ),
    note: z.string(),
  }).nullable(),
  stopped: z.string().nullable().describe("Why it is over, if it is"),
  at: z.string(),
});
export type Investigation = z.infer<typeof Investigation>;

/** A longer wait than this is a pause. It doesn't hold up everything else. */
const SOON_MINUTES = 20;
/** Readings normally take minutes. After this, stop waiting for them. */
const READING_HOURS = 2;
/**
 * A scan laid out for the main thread gets a night, in case nobody is there to
 * start its reader. Waking an investigator sooner costs a round, and the
 * reading would then arrive with nobody waiting for it.
 */
const HANDOUT_HOURS = 12;

/** Results came in with no notifier to say so. Someone has to pick them up. */
export const isUncollected = (investigation: Investigation) =>
  !investigation.stopped && investigation.lastWake?.to === "nobody" &&
  (investigation.waitingFor.length === 0 ||
    !!investigation.lastWake.moreComing);

/**
 * Decide whether a waiting investigator should be woken now.
 *
 * Only wakes when the investigator has called `question wait` (`waitingFor` is
 * non-empty). Direct and manually logged searches run synchronously in the
 * investigator's own turn and never trigger a wake or burn a round.
 */
export async function wakeCandidate<G>(
  context: Context<G>,
  name: string,
  investigation: Investigation,
  jobs: Job[],
  states: Map<string, State>,
) {
  if (investigation.waitingFor.length === 0) return null;
  const pending: Job[] = [];
  const reported = { ...investigation.reportedSearches };
  const ids = new Set<string>();
  const fresh = (key: string, at: string) =>
    at > (reported[key] ?? investigation.assignedAt ?? investigation.at);
  for (const job of jobs) {
    if (
      !job.questions.includes(name) ||
      job.method === "download" || Boolean(job.fileAs)
    ) continue;
    const state = current(job, states.get(job.id));
    if (!finished(state)) pending.push(job);
    if (state?.status !== "done") continue;
    if (
      !investigation.waitingFor.includes(job.id) && !fresh(job.id, state.at)
    ) {
      continue;
    }
    ids.add(job.id);
    reported[job.id] = state.at;
  }
  const early = ids.size > 0;
  if (
    !early && !jobs.some((job) =>
      investigation.waitingFor.includes(job.id) &&
      finished(current(job, states.get(job.id)))
    )
  ) return null;

  // Wait for the whole runnable queued-search batch before spending a round.
  const outstanding = early
    ? pending
    : pending.filter((j) => investigation.waitingFor.includes(j.id));
  const deskSettings = await readDeskSettings(context);
  const sites = resolveSites(deskSettings?.sites);
  const at = new Date().toISOString();
  for (const [site, batch] of Map.groupBy(outstanding, (job) => job.site)) {
    const entry = sites[site];
    const holds = await loadHolds(context, site, entry?.modelType);
    if (
      batch.some((job) =>
        dueAt(job, current(job, states.get(job.id)), holds, entry) <= at
      )
    ) return null;
  }
  return { ids, notes: [] as string[], reported, early };
}

export type Item = {
  job: Job;
  /** finished covers done, given up, and filed but unreadable. */
  stage: "queued" | "reading" | "finished";
  /** When a queued job can run next. Empty: now. */
  due: string;
  /** Even a short site hold releases results. A routine retry can wait. */
  held?: boolean;
  ok: boolean;
  note: string;
};

function readingProgressNote(read: number, record: StoredRecord[]): string {
  if (read === 1) return "read once";
  if (standingOf(record)?.problem === UNCOMPARED) {
    return `${read} readings to compare and settle`;
  }
  return "readings settled";
}

/** Where one job stands, all the way to its scan being read. */
export function itemOf(
  job: Job,
  state: State | null,
  due: string,
  record: StoredRecord[],
  readingFailed: string[],
  at: Date,
  handedOut = false,
): Item {
  if (!finished(state)) {
    return { job, stage: "queued", due, ok: false, note: state?.note ?? "" };
  }
  const end = (ok: boolean, note: string): Item => ({
    job,
    stage: "finished",
    due: "",
    ok,
    note,
  });
  if (state!.status === "gave_up") return end(false, state!.note);
  if (!job.fileAs) {
    return end(
      true,
      state!.result ? `${state!.note} (${state!.result})` : state!.note,
    );
  }
  const name = job.fileAs.record;
  const read = one(record, "citation") ? currentReadings(record).length : 0;
  if (
    all(record, "scanInfo").length > 0 && read > 0 &&
    readingsLeft(record) === 0
  ) {
    return end(true, `record ${name}, ${readingProgressNote(read, record)}`);
  }
  if (readingFailed.length > 0) {
    return end(false, `record ${name} couldn't be read: ${readingFailed[0]}`);
  }
  const hours = handedOut ? HANDOUT_HOURS : READING_HOURS;
  if (at.getTime() - Date.parse(state!.at) > hours * 3_600_000) {
    return end(false, `record ${name} is saved but still not read`);
  }
  return { job, stage: "reading", due: "", ok: false, note: `record ${name}` };
}

/**
 * Wake once nothing more is coming soon and there is something new to look at.
 * A long pause at one site doesn't hold back what the others found.
 */
export function readyToWake(items: Item[], at: Date): boolean {
  const soon = new Date(at.getTime() + SOON_MINUTES * 60_000).toISOString();
  return items.some((i) => i.stage === "finished") &&
    !items.some((i) =>
      i.stage === "reading" || i.stage === "queued" && !i.held && i.due <= soon
    );
}

export async function loadItems(
  context: Context,
  jobs: Job[],
  known?: Map<string, State>,
): Promise<Item[]> {
  if (!jobs.length) return [];
  const at = new Date();
  const [states, deskSettings] = await Promise.all([
    known ? Promise.resolve(known) : loadStates(context),
    readDeskSettings(context),
  ]);
  const siteMap = resolveSites(deskSettings?.sites);
  const sites = [...new Set(jobs.map((j) => j.site))];
  const pauses = new Map(
    await Promise.all(
      sites.map(async (s) =>
        [s, await loadSitePauses(context, s, siteMap[s]?.modelType)] as const
      ),
    ),
  );
  const filings = await loadFilings(context);
  const readers = await context.queryData(
    `modelType == "@josh/genealogy/reader" && dataType == "resource"`,
  );
  const attempts = all(readers, "attempt").filter((a) => a.gaveUp);
  const handedOut = new Set(openHandouts(readers).map((h) => h.record));
  return await Promise.all(jobs.map(async (job) => {
    const state = current(job, states.get(job.id));
    const record = job.fileAs
      ? await context.readModelData(job.fileAs.record)
      : [];
    const filing = currentFiling(filings.get(job.id), state);
    const since = unreadSince(record);
    const siteEntry = siteMap[job.site];
    const sitePauses = pauses.get(job.site)!;
    const item = itemOf(
      job,
      state,
      dueAt(job, state, sitePauses.wait, siteEntry),
      record,
      [
        ...(filing?.gaveUp ? [filing] : []),
        ...attempts.filter((a) =>
          a.record === job.fileAs?.record && String(a.at) > since
        ),
      ].map((f) => String(f.error)),
      at,
      handedOut.has(job.fileAs?.record ?? ""),
    );
    if (
      item.stage === "queued" &&
      sitePauses.holds[heldBy(job, siteEntry)] > at.toISOString()
    ) {
      item.held = true;
    }
    return item;
  }));
}

export function wakeMessage(
  question: string,
  round: number,
  maxRounds: number,
  items: Item[],
  repoDir: string,
  searches: string[] = [],
): string {
  const line = ({ job, note }: Item) => {
    const { by: _, question: __, ...what } = job.arguments;
    const asked = Object.values(what).flatMap((v) => {
      const text = z.string().safeParse(v);
      return text.success ? [text.data] : [];
    });
    return `- ${job.site} ${job.method} ${asked.join(", ")}: ${note}`;
  };
  const list = (title: string, some: Item[]) =>
    some.length > 0 ? [`${title}\n${some.map(line).join("\n")}`] : [];
  const over = items.filter((i) => i.stage === "finished");
  return [
    `Results are in for the question ${question}. This is round ${round} of ${maxRounds}. If you have already handled round ${round}, ignore this.`,
    ...searches,
    ...list("Finished:", over.filter((i) => i.ok)),
    ...list("Didn't work:", over.filter((i) => !i.ok)),
    ...list(
      "Still paused, and not worth waiting for now:",
      items.filter((i) => i.stage === "queued").map((i) => ({
        ...i,
        note: `until ${i.due}. ${i.note}`,
      })),
    ),
    `Carry on from what is saved in Swamp, in ${repoDir}.`,
  ].join("\n\n");
}
