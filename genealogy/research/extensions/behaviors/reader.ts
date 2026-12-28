// swamp-quality-ignore testing-completeness
import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  type Handle,
  JsonObject,
  type JsonRecord,
  KEEP_EVERYTHING,
  now,
  one,
  type StoredRecord,
} from "../../../_shared/runtime.ts";
import { savedSettings } from "../../../_shared/desk_settings.ts";
import {
  ANSWER_HOURS,
  answersTo,
  Handout,
  handoutMessage,
  isStale,
  openHandouts,
  writeTask,
} from "../../../_shared/handouts.ts";
import {
  backoffMinutes,
  RunSummary,
  summarizeBatch,
} from "../../../_shared/jobs.ts";
import { notifierFor } from "../../../_shared/notifier.ts";
import {
  allPagesIn,
  loadFilings,
  loadJobs,
  loadStates,
} from "../../../_shared/queue_data.ts";
import {
  currentReadings,
  readersNeeded,
  type ReadingBasis,
  readingBasisOf,
  readingsLeft,
  unreadSince,
} from "../../../_shared/record_rules.ts";
import {
  type Backend,
  backendFor,
  type Choice,
  choiceKey,
  makerOf,
  modelOf,
  nameOf,
  ReaderSettings,
  upgradeReaderAttributes,
} from "../../../_shared/reader_backends.ts";
import { worthReading } from "../../../_shared/to_read.ts";

const GlobalArgs = z.object({
  pass: z.union([z.literal(1), z.literal(2)]).describe(
    "1 reads everything. 2 reads only what needs a second reader",
  ),
  ...ReaderSettings.shape,
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const Work = z.object({
  most: z.number().int().min(1).max(20).default(2),
  atOnce: z.number().int().min(1).max(6).default(1).describe(
    "How many to read side by side. A handout reader ignores it",
  ),
  records: z.array(z.string()).optional().describe(
    "Read these. Otherwise, whatever is waiting to be read",
  ),
});

/** Schema for a recorded reader attempt and backoff state. */
export const Attempt = z.object({
  record: z.string(),
  tries: z.number(),
  notBefore: z.string().nullable(),
  gaveUp: z.boolean(),
  error: z.string(),
  at: z.string(),
});
/** Type of a recorded reader attempt and backoff state. */
export type Attempt = z.infer<typeof Attempt>;
const MAX_TRIES = 3;
const OUT_OF_USAGE_WAIT_MINUTES = 30;
const MOST_PAGES = 72;
/** A long file is read a part at a time, so no agent has to hold it all. */
const PAGES_AT_ONCE = 12;
/** Swamp allows 100 nested runs per execution; keep headroom for saving and handouts. */
const MAX_NESTED_CALLS = 80;

const Seen = z.object({
  transcription: z.string().min(1),
  unclear: z.array(z.object({
    reading: z.string(),
    other_possibilities: z.array(z.string()),
    where: z.string(),
  })),
  needs_second_reader: z.boolean(),
});

const PROMPT =
  `You are reading a scan of one historical record. The images are in this folder: a whole-page view of each page, and overlapping close-ups named by row and column. Open the whole page first, then every close-up of the part you are reading. Use only these images. This is read only: don't change any existing files, open anything outside this folder, or search for anything.

Write down what is on the page, not what it probably meant.
- Keep the original spelling, even when the same name is spelled differently in two places.
- Put [?] after a doubtful word and [illegible] where you can't read it. Never fill a gap with a guess.
- Mark crossed-out words, blank fields and changes of page.
- Include witnesses, neighbors, clerks and enslaved people. Don't infer relationships.
- List every doubtful name, number or date under "unclear", with the other readings the ink allows.
- Ask for a second reader if anything is handwritten, faded or damaged.`;

/** Who to ask, in order: nobody who is out, or shares a maker with the other reading. */
export function choicesFor(
  settings: ReaderSettings,
  data: StoredRecord[],
  reader: string,
  spent: Set<string>,
): Choice[] {
  const makers = currentReadings(data)
    .filter((r) => r.blind && nameOf(r.reader) !== reader)
    .map((r) => makerOf(modelOf(r.reader)));
  return [settings, ...settings.fallbacks].filter((c, i) =>
    !spent.has(choiceKey(c, i)) && !spent.has(c.model) &&
    (i === 0 || !makers.includes(makerOf(c.model)))
  );
}
/** A reading is signed "reader-1 (model)", since the model can change. */
const signature = (reader: string, model: string) => `${reader} (${model})`;

/** Whether this reader should read the record now. */
export function shouldRead(
  data: StoredRecord[],
  reader: string,
  pass: 1 | 2,
  attempt: Attempt | null,
  at: string,
): boolean {
  if (one(data, "citation")?.form !== "image") return false;
  if (all(data, "scanInfo").length === 0) return false;
  // Once fresh readings are wanted, old failures are forgotten too.
  if (attempt && attempt.at > unreadSince(data)) {
    if (attempt.gaveUp || (attempt.notBefore ?? "") > at) return false;
  }
  return readersNeeded(data) >= pass && readingsLeft(data) > 0 &&
    !currentReadings(data).some((r) => r.blind && nameOf(r.reader) === reader);
}

async function closeUps(folder: string, scans: Uint8Array[], context: {
  extensionFile: (path: string) => string;
  signal: AbortSignal;
}): Promise<string[][]> {
  const source = await Deno.makeTempDir();
  try {
    for (const [i, bytes] of scans.entries()) {
      await Deno.writeFile(
        join(source, String(i + 1).padStart(3, "0")),
        bytes,
      );
    }
    // swamp-quality-ignore deno-command
    const { success, stdout, stderr } = await new Deno.Command("uv", {
      args: [
        "run",
        "--quiet",
        "--script",
        context.extensionFile("files/closeups.py"),
        source,
        folder,
        String(MOST_PAGES),
        String(PAGES_AT_ONCE),
      ],
      signal: context.signal,
    }).output();
    if (!success) throw new Error(new TextDecoder().decode(stderr).trim());
    return z.array(z.array(z.string())).parse(
      JSON.parse(new TextDecoder().decode(stdout)),
    );
  } finally {
    await Deno.remove(source, { recursive: true });
  }
}

/** The account's usage ran out. Nothing is wrong with the scan. */
class OutOfUsage extends Error {}

/** This execution reached Swamp's nested-call budget; remaining scans wait for the next run. */
class BudgetReached extends Error {}

/**
 * Nested-call cost for one part on this choice (Claude delegates to
 * `@swamp/agent-runner` and may perform one compatibility retry on older
 * runner releases, taking up to 3 nested calls per part).
 */
function nestedCostPerPart(choice: Choice): number {
  if (choice.provider !== "behavior") return 0;
  return choice.modelType === "@josh/genealogy/readers/claude" ? 3 : 1;
}

/** Lay the scan out for reading. Returns a folder and a prompt for each part. */
async function layOut(
  context: Context<GlobalArgs>,
  record: string,
  data: StoredRecord[],
  folder: string,
) {
  // A page held back is usually the same page again, from the import.
  const pages = all(data, "scanInfo");
  const wanted = pages.filter((s) => s.read !== false);
  const scans = await Promise.all(
    (wanted.length > 0 ? wanted : pages).map((s) => String(s.file)).sort().map(
      async (file) => {
        const bytes = await context.dataRepository.getContent(
          "@josh/genealogy/record",
          record,
          `scan-${file}`,
        );
        if (!bytes) throw new Error(`The stored scan ${file} is missing.`);
        return bytes;
      },
    ),
  );
  const parts = await closeUps(folder, scans, context);
  const only = one(data, "citation")?.part;
  return parts.map((images, i) => ({
    folder: join(folder, `${i + 1}`),
    prompt: [
      PROMPT,
      ...(only ? [`Transcribe only this part: ${only}`] : []),
      ...(parts.length > 1
        ? [
          `This is part ${
            i + 1
          } of ${parts.length} of a long file. Other agents read the rest.`,
        ]
        : []),
      `The images, all of them:\n${images.join("\n")}`,
    ].join("\n\n"),
  }));
}

/** Our names for files and folders give the answer away, so use neutral ones. */
const neutralFolder = () => Deno.makeTempDir({ prefix: "scan-" });

async function readScan(
  context: Context<GlobalArgs>,
  backend: Backend,
  record: string,
  data: StoredRecord[],
  reserveCalls: (needed: number) => void,
  costPerPart: number,
): Promise<{
  seen: z.infer<typeof Seen>[];
  sealed: boolean;
  basis: ReadingBasis;
}> {
  const folder = await neutralFolder();
  try {
    const basis = readingBasisOf(data);
    const parts = await layOut(context, record, data, folder);
    // Reserve budget for all parts plus the final record.read call.
    reserveCalls(parts.length * costPerPart + 1);
    const seen = [];
    let sealed = parts.length > 0;
    for (const part of parts) {
      const answer = await backend.ask({
        ...part,
        schema: withoutSchemaKey(JsonObject.parse(z.toJSONSchema(Seen))),
      });
      if (answer.outOfUsage) throw new OutOfUsage(answer.output);
      if (!(answer.sealed ?? backend.sealed)) sealed = false;
      seen.push(understand(answer.output));
    }
    return { seen, sealed, basis };
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

/** Leave a scan ready for an agent that someone else starts. */
async function handOut(
  context: Context<GlobalArgs>,
  { model, startWith }: ReaderSettings,
  record: string,
  data: StoredRecord[],
): Promise<Handout> {
  const folder = await neutralFolder();
  try {
    const basis = readingBasisOf(data);
    const tasks = [];
    for (const part of await layOut(context, record, data, folder)) {
      const schema = withoutSchemaKey(JsonObject.parse(z.toJSONSchema(Seen)));
      tasks.push(await writeTask(part.folder, part.prompt, schema));
    }
    return {
      record,
      folder,
      tasks,
      model,
      basis,
      startWith,
      told: null,
      toldTo: null,
      closed: null,
      at: now(),
    };
  } catch (error) {
    await Deno.remove(folder, { recursive: true });
    throw error;
  }
}

/** Tell the main thread what to start. Returns whether it was told. */
async function tellMain(
  context: Context<GlobalArgs>,
  to: string | null,
  handouts: Handout[],
): Promise<boolean> {
  const asDesk = { ...context, globalArgs: {} };
  const { notifier: config, repository } = await savedSettings(asDesk);
  const repoDir = repository ?? context.repoDir;
  const notifier = notifierFor(config, { ...context, repoDir });
  if (!notifier || !to) return false;
  const reader = context.definition.name;
  const failed = await notifier.send({
    to,
    role: "main",
    question: reader,
    message: handoutMessage(reader, handouts, repoDir),
  });
  // Not told, so the next run tries again. The desk lists them meanwhile.
  return failed === null;
}

/** Make sense of one agent's answer. */
export function understand(output: string): z.infer<typeof Seen> {
  try {
    // Some models wrap JSON in a code block however firmly they are told.
    const [, inside] =
      /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(output.trim()) ??
        [];
    return Seen.parse(JSON.parse(inside ?? output));
  } catch {
    throw new Error(
      `The agent gave no usable answer: ${output.slice(0, 300)}`,
    );
  }
}

/** Codex refuses a schema with extra keys such as $schema. */
function withoutSchemaKey({ $schema: _, ...schema }: JsonRecord) {
  return schema;
}

function buildSlotBackends(
  allChoices: Choice[],
  slots: number,
  handsOut: boolean,
  context: Context<GlobalArgs>,
): Map<string, Backend> {
  const backends = new Map<string, Backend>();
  if (handsOut) return backends;
  for (let slot = 0; slot < slots; slot++) {
    for (const [i, choice] of allChoices.entries()) {
      backends.set(
        `${slot}:${choiceKey(choice, i)}`,
        backendFor(choice, context, slot),
      );
    }
  }
  return backends;
}

type BatchCounters = {
  attempted: number;
  succeeded: number;
  deferred: number;
  failed: number;
  errors: string[];
};

const isStaleBasisError = (cause: unknown) =>
  cause instanceof Error &&
  cause.message.includes("changed while it was being read");

/** Behavior definition for a blind scan reader with fallback providers and handout collection. */
export const behavior = {
  type: "@josh/genealogy/reader",
  version: "2026.12.27.3",
  description:
    "Reads scans with an agent that sees only the scan. Run two, so hard records get two separate readings.",
  globalArguments: GlobalArgs,
  upgrades: [
    {
      toVersion: "2026.12.27.3",
      description:
        "Migrate legacy claude/codex/antigravity provider configs to provider: behavior targeting @josh/genealogy/readers/*",
      upgradeAttributes: upgradeReaderAttributes,
    },
  ],
  resources: {
    attempt: {
      description: "A reading that failed, and when to try again",
      schema: Attempt,
      ...KEEP_EVERYTHING,
    },
    handout: {
      description: "A scan left ready for an agent someone else starts",
      schema: Handout,
      ...KEEP_EVERYTHING,
    },
    run: {
      description: "Summary of the most recent reader batch",
      schema: RunSummary,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    work: {
      kind: "update",
      description:
        "Read what is waiting, one record at a time. A handout reader collects finished answers, then lays out what is next",
      arguments: Work,
      execute: async (
        args: z.infer<typeof Work>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs);
        const handsOut = settings.provider === "handout";
        const allChoices = [settings, ...settings.fallbacks];
        const indexOfChoice = new Map(allChoices.map((c, i) => [c, i]));
        const slots = handsOut ? 1 : args.atOnce;
        const backends = buildSlotBackends(
          allChoices,
          slots,
          handsOut,
          context,
        );
        const reader = context.definition.name;
        const spent = new Set<string>();
        const counts: BatchCounters = {
          attempted: 0,
          succeeded: 0,
          deferred: 0,
          failed: 0,
          errors: [],
        };
        let nestedCalls = 0;
        const reserveCalls = (needed: number) => {
          if (needed > MAX_NESTED_CALLS) {
            throw new Error(
              `Reading needs ${needed} nested Swamp runs, exceeding the per-run budget of ${MAX_NESTED_CALLS}.`,
            );
          }
          if (nestedCalls > 0 && nestedCalls + needed > MAX_NESTED_CALLS) {
            throw new BudgetReached();
          }
          nestedCalls += needed;
        };
        const stored = (type: string) =>
          context.queryData(
            `modelType == "@josh/genealogy/${type}" && dataType == "resource"`,
          );
        const [jobs, states, filings, onFile, claims] = await Promise.all([
          loadJobs(context),
          loadStates(context),
          loadFilings(context),
          stored("record"),
          stored("claim"),
        ]);
        const records = new Map<string, StoredRecord[]>();
        for (const item of onFile) {
          const data = records.get(item.modelName);
          if (data) data.push(item);
          else records.set(item.modelName, [item]);
        }
        const cited = all(claims, "evidence").map((e) => String(e.record));
        const handles: Handle[] = [];
        const save = async (
          record: string,
          seen: z.infer<typeof Seen>[],
          sealed: boolean,
          model = settings.model,
          basis?: ReadingBasis,
        ) => {
          const readArgs: JsonRecord = {
            reader: signature(reader, model),
            text: seen.map((s) => s.transcription).join("\n\n"),
            blind: true,
            sealed,
            hard: seen.some((s) => s.needs_second_reader),
            unclear: seen.flatMap((s) => s.unclear).map((u) =>
              `${u.reading} (${u.where}). Could be: ${
                u.other_possibilities.join("; ") || "not known"
              }`
            ),
          };
          if (basis) readArgs.basis = basis;
          const saved = await context.runModel({
            modelType: "@josh/genealogy/record",
            name: record,
            method: "read",
            arguments: readArgs,
          });
          if (!saved.ok) throw new Error(saved.error.message);
        };
        const lastTry = async (record: string) => {
          const failed = await context.readResource(`attempt-${record}`);
          return failed ? Attempt.parse(failed) : null;
        };
        const saveFailure = async (record: string, cause: unknown) => {
          context.signal.throwIfAborted();
          const outOfUsage = cause instanceof OutOfUsage;
          const tries = ((await lastTry(record))?.tries ?? 0) +
            (outOfUsage ? 0 : 1);
          const wait = outOfUsage
            ? OUT_OF_USAGE_WAIT_MINUTES
            : backoffMinutes(tries);
          const message = cause instanceof Error
            ? cause.message
            : String(cause);
          if (outOfUsage) {
            counts.deferred++;
          } else {
            counts.failed++;
            counts.errors.push(`${record}: ${message}`);
          }
          handles.push(
            await context.writeResource("attempt", `attempt-${record}`, {
              record,
              tries,
              notBefore: new Date(Date.now() + wait * 60_000).toISOString(),
              gaveUp: tries >= MAX_TRIES,
              error: message,
              at: now(),
            }),
          );
          return outOfUsage;
        };
        const saveHandout = async (handout: Handout) => {
          handles.push(
            await context.writeResource(
              "handout",
              `handout-${handout.record}`,
              handout,
            ),
          );
        };
        const out: Handout[] = [];
        const justDone = new Set<string>();
        const collectHandout = async (handout: Handout) => {
          const answers = await answersTo(handout);
          const stale = answers === null && isStale(handout, new Date());
          if (answers === null && !stale) {
            out.push(handout);
            return;
          }
          justDone.add(handout.record);
          if (stale) {
            counts.attempted++;
            await saveFailure(
              handout.record,
              `No answer ${ANSWER_HOURS} hours after the main thread was told`,
            );
          } else if (Array.isArray(answers)) {
            counts.attempted++;
            await saveHandoutAnswers(handout, answers);
          }
          await saveHandout({ ...handout, closed: now() });
          if (answers !== "gone") {
            await Deno.remove(handout.folder, { recursive: true });
          }
        };
        const saveHandoutAnswers = async (
          handout: Handout,
          answers: string[],
        ) => {
          let seen = null;
          try {
            seen = answers.map(understand);
          } catch (error) {
            await saveFailure(handout.record, error);
            return;
          }
          // Reject legacy basis-less handouts if a new page or dispute arrived
          // after the handout was prepared.
          if (!handout.basis) {
            const latest = await context.readModelData(handout.record);
            const recordData = latest.length > 0
              ? latest
              : records.get(handout.record) ?? [];
            const since = unreadSince(recordData);
            if (since && handout.at <= since) {
              counts.deferred++;
              return;
            }
          }
          try {
            nestedCalls += 1;
            await save(
              handout.record,
              seen,
              false,
              handout.model,
              handout.basis,
            );
            counts.succeeded++;
          } catch (error) {
            if (!isStaleBasisError(error)) throw error;
            counts.deferred++;
          }
        };
        for (
          const handout of openHandouts(
            await context.readModelData(context.definition.name),
          )
        ) {
          await collectHandout(handout);
        }
        const mainThread = z.string().nullable().parse(
          one(await context.readModelData("desk"), "desk")?.mainThread ?? null,
        );
        const fresh = new Set<Handout>();
        let read = out.length;
        const pending = [
          ...new Set(args.records ?? worthReading(jobs, cited, records)),
        ];
        // Concurrent worker slots pull the next record from this shared list.
        const takeNext = () => pending.shift();
        let stopped = false;
        const canStartRecord = async (
          record: string,
          data: StoredRecord[],
        ): Promise<boolean> => {
          if (!allPagesIn(record, jobs, states, filings, data)) return false;
          if (justDone.has(record) || out.some((h) => h.record === record)) {
            return false;
          }
          const last = await lastTry(record);
          return shouldRead(data, reader, settings.pass, last, now());
        };
        const processRecord = async (
          record: string,
          data: StoredRecord[],
          slot: number,
        ) => {
          counts.attempted++;
          try {
            if (handsOut) {
              const handout = await handOut(context, settings, record, data);
              fresh.add(handout);
              out.push(handout);
              counts.succeeded++;
            } else {
              await readNow(record, data, slot);
              counts.succeeded++;
            }
          } catch (error) {
            if (error instanceof BudgetReached) {
              counts.deferred++;
              stopped = true;
              return;
            }
            if (await saveFailure(record, error)) stopped = true;
          }
        };
        const readOn = async (slot: number) => {
          while (true) {
            if (stopped || read >= args.most) return;
            const record = takeNext();
            if (record === undefined) return;
            const data = records.get(record) ?? [];
            if (!await canStartRecord(record, data)) continue;
            if (stopped || read >= args.most) return;
            read++;
            await processRecord(record, data, slot);
          }
        };
        const readNow = async (
          record: string,
          data: StoredRecord[],
          slot: number,
        ) => {
          let said = "Everyone who may read this is out of usage";
          while (true) {
            const latest = await context.readModelData(record);
            const currentData = latest.length > 0 ? latest : data;
            const [choice] = choicesFor(settings, currentData, reader, spent);
            if (!choice) throw new OutOfUsage(said);
            const idx = indexOfChoice.get(choice) ?? 0;
            const key = choiceKey(choice, idx);
            const backend = backends.get(`${slot}:${key}`)!;
            try {
              const { seen, sealed, basis } = await readScan(
                context,
                backend,
                record,
                currentData,
                reserveCalls,
                nestedCostPerPart(choice),
              );
              const makers = choicesFor(
                settings,
                await context.readModelData(record),
                reader,
                new Set(),
              );
              if (!makers.includes(choice)) continue;
              return await save(record, seen, sealed, choice.model, basis);
            } catch (error) {
              if (!(error instanceof OutOfUsage)) throw error;
              spent.add(key);
              said = error.message;
            }
          }
        };
        await Promise.all(
          Array.from({ length: slots }, (_, slot) => readOn(slot)),
        );
        const untold = out.filter((h) => !h.told || h.toldTo !== mainThread);
        let told = false;
        try {
          told = untold.length > 0 &&
            await tellMain(context, mainThread, untold);
        } finally {
          // Swamp wants each one written once a run, so wait until it is known.
          for (const handout of untold) {
            if (told) {
              await saveHandout({
                ...handout,
                told: now(),
                toldTo: mainThread,
              });
            } else if (fresh.has(handout)) await saveHandout(handout);
          }
        }
        handles.push(
          await context.writeResource(
            "run",
            "run-last",
            summarizeBatch({ ...counts, at: now() }),
          ),
        );
        return { dataHandles: handles };
      },
    },
  },
};
