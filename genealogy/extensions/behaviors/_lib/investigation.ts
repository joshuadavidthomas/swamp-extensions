import { z } from "npm:zod@4";
import { all, type Context, one, type StoredRecord } from "./runtime.ts";
import { current, dueAt, finished, type Job, type State } from "./jobs.ts";
import {
  currentFiling,
  loadFilings,
  loadHolds,
  loadStates,
} from "./queue_data.ts";
import { currentReadings, readingsLeft } from "./record_rules.ts";

export const Investigation = z.object({
  mainThread: z.string().describe("T3 Code thread the owner is talking in"),
  childThread: z.string().describe("The investigator's thread, attached to it"),
  round: z.number().int(),
  maxRounds: z.number().int().min(1).max(50).default(6),
  waitingFor: z.array(z.string()).describe("Job IDs. Empty: not waiting"),
  lastWake: z.object({
    at: z.string(),
    to: z.enum(["investigator", "main"]),
    note: z.string(),
  }).nullable(),
  stopped: z.string().nullable().describe("Why it is over, if it is"),
  at: z.string(),
});
export type Investigation = z.infer<typeof Investigation>;

export const MOST_AT_ONCE = 2;
/** A longer wait than this is a pause. It doesn't hold up everything else. */
const SOON_MINUTES = 20;
/** Readings normally take minutes. After this, stop waiting for them. */
const READING_HOURS = 2;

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
  if (+at - Date.parse(state!.at) > READING_HOURS * 3_600_000) {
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
  const attempts = (await context.queryData(
    `modelType == "@josh/genealogy/reader" && specName == "attempt" && dataType == "resource"`,
  )).map((d) => d.attributes).filter((a) => a.gaveUp);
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

/** Message a T3 Code thread. Returns what went wrong, or null. */
export async function sendMessage(
  context: Context,
  threadId: string,
  name: string,
  prompt: string,
): Promise<string | null> {
  const result = await context.runModel({
    modelType: "@josh/t3code/runner",
    name: "t3-runner",
    method: "send",
    arguments: { threadId, name: `wake-${name}`, prompt, wait: false },
  });
  return result.ok ? null : result.error.message;
}
