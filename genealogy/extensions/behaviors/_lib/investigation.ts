import { z } from "npm:zod@4";
import { all, type Context, one, type StoredRecord } from "./runtime.ts";
import { current, dueAt, finished, type Job, type State } from "./jobs.ts";
import { openHandouts } from "./handouts.ts";
import {
  currentFiling,
  loadFilings,
  loadHolds,
  loadStates,
} from "./queue_data.ts";
import { currentReadings, readingsLeft } from "./record_rules.ts";

export const Investigation = z.object({
  mainThread: z.string().describe("Where the owner is talking"),
  childThread: z.string().describe(
    "How to reach the investigator, in whatever form the notifier takes",
  ),
  round: z.number().int(),
  maxRounds: z.number().int().min(1).max(50).default(6),
  waitingFor: z.array(z.string()).describe("Job IDs. Empty: not waiting"),
  lastWake: z.object({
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
export const isUncollected = (i: Investigation) =>
  !i.stopped && i.waitingFor.length === 0 && i.lastWake?.to === "nobody";

export type Item = {
  job: Job;
  /** finished covers done, given up, and filed but unreadable. */
  stage: "queued" | "reading" | "finished";
  /** When a queued job can run next. Empty: now. */
  due: string;
  ok: boolean;
  note: string;
};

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
  if (!job.fileAs) return end(true, state!.note);
  const name = job.fileAs.record;
  const read = one(record, "citation") ? currentReadings(record).length : 0;
  if (
    all(record, "scanInfo").length > 0 && read > 0 &&
    readingsLeft(record) === 0
  ) {
    return end(
      true,
      `record ${name}, ${
        read > 1 ? `${read} readings to compare and settle` : "read once"
      }`,
    );
  }
  if (readingFailed.length > 0) {
    return end(false, `record ${name} couldn't be read: ${readingFailed[0]}`);
  }
  const hours = handedOut ? HANDOUT_HOURS : READING_HOURS;
  if (+at - Date.parse(state!.at) > hours * 3_600_000) {
    return end(false, `record ${name} is saved but still not read`);
  }
  return { job, stage: "reading", due: "", ok: false, note: `record ${name}` };
}

/**
 * Wake once nothing more is coming soon and there is something new to look at.
 * A long pause at one site doesn't hold back what the others found.
 */
export function readyToWake(items: Item[], at: Date): boolean {
  const soon = new Date(+at + SOON_MINUTES * 60_000).toISOString();
  return items.some((i) => i.stage === "finished") &&
    !items.some((i) =>
      i.stage === "reading" || i.stage === "queued" && i.due <= soon
    );
}

export async function loadItems(
  context: Context,
  jobs: Job[],
): Promise<Item[]> {
  const at = new Date();
  const states = await loadStates(context);
  const sites = [...new Set(jobs.map((j) => j.site))];
  const holds = new Map(
    await Promise.all(
      sites.map(async (s) => [s, await loadHolds(context, s)] as const),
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
    const disputedAt = String(one(record, "dispute")?.at ?? "");
    return itemOf(
      job,
      state,
      dueAt(job, state, holds.get(job.site)!),
      record,
      [
        ...(filing?.gaveUp ? [filing] : []),
        ...attempts.filter((a) =>
          a.record === job.fileAs?.record && String(a.at) > disputedAt
        ),
      ].map((f) => String(f.error)),
      at,
      handedOut.has(job.fileAs?.record ?? ""),
    );
  }));
}

export function wakeMessage(
  question: string,
  round: number,
  maxRounds: number,
  items: Item[],
  repoDir: string,
): string {
  const line = ({ job, note }: Item) => {
    const { by: _, question: __, ...what } = job.arguments;
    const asked = Object.values(what).filter((v) => typeof v === "string");
    return `- ${job.site} ${job.method} ${asked.join(", ")}: ${note}`;
  };
  const list = (title: string, some: Item[]) =>
    some.length > 0 ? [`${title}\n${some.map(line).join("\n")}`] : [];
  const over = items.filter((i) => i.stage === "finished");
  return [
    `Results are in for the question ${question}. This is round ${round} of ${maxRounds}. If you have already handled round ${round}, ignore this.`,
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
