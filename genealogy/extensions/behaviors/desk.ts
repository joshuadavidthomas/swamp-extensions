// swamp-quality-ignore testing-completeness
import { stillToRead } from "../../_shared/to_read.ts";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  jsonEqual,
  JsonObject,
  type JsonRecord,
  KEEP_EVERYTHING,
  now,
  one,
  type StoredRecord,
} from "../../_shared/runtime.ts";
import { loadFile, Review, reviewLists } from "../../_shared/file.ts";
import { DeskSettings } from "../../_shared/desk_settings.ts";
import { openHandouts } from "../../_shared/handouts.ts";
import { completedSearch, loadSearches } from "../../_shared/history.ts";
import {
  Investigation,
  isUncollected,
  wakeCandidate,
} from "../../_shared/investigation.ts";
import {
  backoffMinutes,
  current,
  finished,
  type Job,
} from "../../_shared/jobs.ts";
import {
  currentFiling,
  Filing,
  isFiled,
  loadFilings,
  loadHolds,
  loadJobs,
  loadStates,
} from "../../_shared/queue_data.ts";
import { autoSettlement, UNCOMPARED } from "../../_shared/record_rules.ts";
import { resolveSites, SITE_PRESETS } from "../../_shared/site_registry.ts";

const Desk = z.object({
  mainThread: z.string().describe("Where the owner is talking"),
  at: z.string(),
});
/** Tries before a download that can't be filed is left for a person. */
const MOST_FILINGS = 4;
const MAX_UNMARKED_SEARCHES = 25;
const SWAMP_MAX_NESTED_RUNS = 100;
const MAX_FILINGS_PER_RUN = 20;
const MAX_SETTLEMENTS_PER_RUN = 20;
const CALLS_PER_FILING = 3;
const CALLS_PER_WAKE = 3;
const Summary = Review.extend({
  notStarted: z.number().default(0).describe(
    "Claims with no evidence cited yet, such as an imported tree. Not listed",
  ),
  questions: z.array(z.object({
    question: z.string(),
    asks: z.string(),
    status: z.string(),
    note: z.string(),
    investigator: z.string().nullable().describe("How to reach them"),
    round: z.string(),
    waitingFor: z.number().describe("Jobs not finished yet"),
  })),
  unmarkedSearches: z.object({
    total: z.number(),
    searches: z.array(z.object({
      site: z.string(),
      name: z.string(),
      hits: z.number(),
      questions: z.array(z.string()),
      at: z.string(),
    })),
  }).default({ total: 0, searches: [] }).describe(
    "Finished searches with hits nobody has marked. Oldest 25 first, with the site and saved data name",
  ),
  untouchedTruncated: z.boolean().default(false).describe(
    "True when more than 25 unmarked searches exist and unmarkedSearches.searches was truncated",
  ),
  resultsIn: z.array(z.string()).default([]).describe(
    "Questions whose results are in, with nobody told. Their investigators can carry on",
  ),
  nextUp: z.array(z.object({
    person: z.string(),
    name: z.string(),
    rank: z.string(),
    why: z.string(),
  })).default([]).describe(
    "Dead ends most worth investigating next, from the last tree refresh. Ask the owner before opening one",
  ),
  nextUpTruncated: z.boolean().default(false).describe(
    "True when more open hot/warm dead ends exist than nextUp lists",
  ),
  toHandOut: z.array(z.object({
    reader: z.string(),
    tasks: z.array(z.string()),
    model: z.string(),
    startWith: JsonObject,
    since: z.string(),
    told: z.boolean().describe("This main thread was already asked"),
  })).default([]).describe(
    "Scans waiting for an agent. Start one for each task file, unless one is already on it",
  ),
  toOrder: z.array(z.string()).describe("Records only a person can get"),
  toRead: z.number().default(0).describe(
    "Scans no reader has got to, or that need a second one",
  ),
  toSettle: z.array(z.string()).describe("Records with readings to compare"),
  problems: z.array(z.string()),
  pauses: z.array(z.string()),
  jobs: z.object({ waiting: z.number(), done: z.number(), gaveUp: z.number() }),
  since: z.string().nullable().describe("When this was last looked at"),
  news: z.array(z.string()).describe("What changed since then"),
  at: z.string(),
});
type Summary = z.infer<typeof Summary>;

/** A verdict belongs to a hit at one site, across all its searches. */
function unmarkedSearches(
  { searches, verdicts }: Awaited<ReturnType<typeof loadSearches>>,
  jobs: Job[],
  states: Awaited<ReturnType<typeof loadStates>>,
) {
  const scopeOf = (d: StoredRecord) => d.modelName || d.modelType;
  const marked = new Set(
    verdicts.map((d) => `${scopeOf(d)}/${d.attributes.id}`),
  );
  const asked = new Map<string, Set<string>>();
  for (const j of jobs) {
    const state = current(j, states.get(j.id));
    if (state?.status !== "done" || !state.result) continue;
    const key = `${j.site}/${state.result}`;
    const names = asked.get(key) ?? new Set<string>();
    for (const question of j.questions) names.add(question);
    asked.set(key, names);
  }
  const HitId = z.object({ id: z.string() });
  const pending = searches.filter(completedSearch).flatMap((d) => {
    const { hits, question, at } = d.attributes;
    if (
      !Array.isArray(hits) || !hits.length ||
      hits.some((h) => {
        const parsedHit = HitId.safeParse(h);
        return parsedHit.success &&
          marked.has(`${scopeOf(d)}/${parsedHit.data.id}`);
      })
    ) return [];
    const questions = asked.get(`${d.modelName}/${d.name}`) ??
      new Set<string>();
    const parsedQuestion = z.string().safeParse(question);
    if (parsedQuestion.success) questions.add(parsedQuestion.data);
    return [{
      site: d.modelName,
      name: d.name,
      questions: [...questions],
      hits: hits.length,
      at: String(at),
    }];
  }).sort((a, b) => a.at.localeCompare(b.at) || a.name.localeCompare(b.name));
  return {
    total: pending.length,
    searches: pending.slice(0, MAX_UNMARKED_SEARCHES),
  };
}

const Look = z.object({
  mainThread: z.string().optional().describe(
    "The thread the owner is talking in. Messages with nowhere else to go are sent here",
  ),
});

const AssignInvestigation = z.object({
  question: z.string().min(1).describe("Question behavior name to assign"),
  mainThread: z.string().describe("Where to reach the owner's thread"),
  childThread: z.string().describe("Where to reach the investigator"),
  maxRounds: z.number().int().min(1).max(20).default(6).describe(
    "Wakes before stopping and reporting back",
  ),
});

const Reservation = AssignInvestigation.extend({
  reservationId: z.string(),
  status: z.enum(["open", "closed"]),
  at: z.string(),
});

const query = <G>(context: Context<G>, type: string) =>
  context.queryData(
    `modelType == "@josh/genealogy/${type}" && dataType == "resource"`,
  );

/** This many unread scans means the readers aren't keeping up. */
const PILE = 40;

/** What to tell someone who has been away. */
export function newsSince(
  last: Summary | null,
  next: Pick<
    Summary,
    "toReview" | "byPanel" | "questions" | "jobs" | "problems"
  >,
): string[] {
  if (!last) return [];
  const waiting = new Set(last.toReview.map((c) => c.claim));
  const more = next.toReview.filter((c) => !waiting.has(c.claim)).length;
  const admitted = new Set(last.byPanel.map((c) => c.claim));
  const before = new Map(last.questions.map((q) => [q.question, q.status]));
  const known = new Set(last.problems);
  const jobs = next.jobs.done - last.jobs.done;
  return [
    ...next.byPanel.filter((c) => !admitted.has(c.claim))
      .map((c) => `The judges let in: ${c.says}`),
    ...(more > 0 ? [`${more} more waiting for a review`] : []),
    ...next.questions.filter((q) => before.get(q.question) !== q.status)
      .map((q) => `${q.question} is now ${q.status.replace("_", " ")}`),
    ...(jobs > 0
      ? [`${jobs} more ${jobs === 1 ? "job" : "jobs"} finished`]
      : []),
    ...next.problems.filter((p) => !known.has(p)),
  ];
}

/** Turn a finished download into a record. Returns what went wrong, or null. */
async function file<G>(
  context: Context<G>,
  job: Job,
  record: StoredRecord[],
  modelType?: string,
): Promise<string | null> {
  const { record: name, read, mayBeAbout, ...citation } = job.fileAs!;
  const id = String(job.arguments.id);
  const run = async (method: string, args: JsonRecord) => {
    try {
      const result = await context.runModel({
        modelType: "@josh/genealogy/record",
        name,
        method,
        arguments: args,
      });
      return result.ok ? null : result.error.message;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  if (!one(record, "citation")) {
    const url = citation.url ?? (await context.readModelData(job.site))
      .find((d) => d.specName === "download" && d.attributes.id === id)
      ?.attributes.url;
    const error = await run("cite", { ...citation, url, form: "image" });
    if (error) return error;
  }
  // What was said before stands, since somebody may have corrected it.
  if (mayBeAbout && !one(record, "mayBeAbout")) {
    const error = await run("may_be_about", {
      people: mayBeAbout,
      by: job.by,
      evenIfUnknown: true,
    });
    if (error) return error;
  }
  const download: JsonRecord = { site: job.site, id };
  if (modelType) download.modelType = modelType;
  return await run("attach", { download, read });
}

/** Save the settings if they changed, for the questions to follow. */
async function saveSettings(context: Context<DeskSettings>) {
  const settings = DeskSettings.parse(context.globalArgs);
  const last = await context.readResource("settings");
  if (last && jsonEqual(DeskSettings.parse(last), settings)) return [];
  return [await context.writeResource("settings", "settings", settings)];
}

/** Behavior definition for the central research desk, status summary, and background errands. */
export const behavior = {
  type: "@josh/genealogy/desk",
  version: "2026.12.27.1",
  description:
    'Where everything stands, and the errands between steps. Make one, called "desk".',
  globalArguments: DeskSettings,
  resources: {
    desk: {
      description: "The main thread",
      schema: Desk,
      ...KEEP_EVERYTHING,
    },
    settings: {
      description: "The settings in use, for questions to follow",
      schema: DeskSettings,
      ...KEEP_EVERYTHING,
    },
    summary: {
      description: "Where everything stands, and what changed",
      schema: Summary,
      ...KEEP_EVERYTHING,
    },
    filing: {
      description: "A download that was filed as a record, or why it wasn't",
      schema: Filing,
      ...KEEP_EVERYTHING,
    },
    reservation: {
      description:
        "Serialized investigation admission written under the desk lock before assigning a question",
      schema: Reservation,
      lifetime: "infinite" as const,
      garbageCollection: 1,
    },
  },
  methods: {
    save_settings: {
      kind: "update",
      description: "Pass changed settings on. The other methods do this too",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: Context<DeskSettings>,
      ) => ({ dataHandles: await saveSettings(context) }),
    },
    assign_investigation: {
      kind: "update",
      description:
        "Serialize investigator admission under the desk lock, enforcing maxInvestigations and non-overlapping people before assigning the question",
      arguments: AssignInvestigation,
      execute: async (
        args: z.infer<typeof AssignInvestigation>,
        context: Context<DeskSettings>,
      ) => {
        const settings = DeskSettings.parse(context.globalArgs);
        const handles = await saveSettings(context);
        const targetData = await context.readModelData(args.question);
        const target = one(targetData, "question");
        if (!target) throw new Error(`Open ${args.question} first.`);
        const about = z.array(z.string()).default([]).parse(target.about);
        const allQuestionData = await query(context, "question");
        const activeOthers = allQuestionData
          .filter((d) =>
            d.specName === "investigation" &&
            d.modelName !== args.question &&
            !Investigation.parse(d.attributes).stopped
          )
          .map((d) => d.modelName);
        for (const item of allQuestionData) {
          if (
            item.specName !== "question" ||
            !activeOthers.includes(item.modelName)
          ) continue;
          const otherAbout = z.array(z.string()).default([]).parse(
            item.attributes.about,
          );
          const shared = otherAbout.filter((person) => about.includes(person));
          if (shared.length > 0) {
            throw new Error(
              `${item.modelName} is already being investigated and is also about ${
                shared.join(" and ")
              }. Wait for it, or add this to it as a lead.`,
            );
          }
        }
        if (activeOthers.length >= settings.maxInvestigations) {
          throw new Error(
            `Already investigating ${
              activeOthers.join(" and ")
            }. Release one before starting another, or raise the desk's maxInvestigations.`,
          );
        }
        const reservationId = crypto.randomUUID();
        await context.writeResource(
          "reservation",
          "reservation-active",
          { ...args, reservationId, status: "open", at: now() },
        );
        try {
          const assigned = await context.runModel({
            modelType: "@josh/genealogy/question",
            name: args.question,
            method: "assign",
            arguments: {
              mainThread: args.mainThread,
              childThread: args.childThread,
              maxRounds: args.maxRounds,
            },
          });
          if (!assigned.ok) throw new Error(assigned.error.message);
        } finally {
          handles.push(
            await context.writeResource(
              "reservation",
              "reservation-active",
              { ...args, reservationId, status: "closed", at: now() },
            ),
          );
        }
        return { dataHandles: handles };
      },
    },
    where_are_we: {
      kind: "update",
      description:
        "What needs the owner, what is in progress, what is stuck, and what changed since last time",
      arguments: Look,
      execute: async (
        args: z.infer<typeof Look>,
        context: Context<DeskSettings>,
      ) => {
        const [tree, asked, jobs, states, filings, attempts, history] =
          await Promise
            .all([
              loadFile(context),
              query(context, "question"),
              loadJobs(context),
              loadStates(context),
              loadFilings(context),
              query(context, "reader"),
              loadSearches(context),
            ]);
        const at = now();
        const stateOf = (j: Job) => current(j, states.get(j.id));
        const open = new Set(
          jobs.filter((j) => !finished(stateOf(j))).map((j) => j.id),
        );
        const names = [...new Set(asked.map((d) => d.modelName))];
        const questions = names.flatMap((name) => {
          const data = asked.filter((d) => d.modelName === name);
          const q = one(data, "question");
          const stored = one(data, "investigation");
          const investigation = stored ? Investigation.parse(stored) : null;
          return q
            ? [{
              question: name,
              asks: String(q.asks),
              status: String(q.status),
              note: investigation?.stopped || String(q.note),
              investigator: investigation && !investigation.stopped
                ? investigation.childThread
                : null,
              round: investigation
                ? `${investigation.round} of ${investigation.maxRounds}`
                : "",
              waitingFor: (investigation?.waitingFor ?? []).filter((id) =>
                open.has(id)
              ).length,
            }]
            : [];
        });
        const settings = DeskSettings.parse(context.globalArgs);
        const sites = resolveSites(settings.sites);
        const holds = await Promise.all(
          Object.values(sites).map(async (site) =>
            Object.entries(
              await loadHolds(context, site.name, site.modelType, {
                includeRest: false,
              }),
            )
              .filter(([, until]) => until > at)
              .map(([what, until]) => `${site.name}: no ${what} until ${until}`)
          ),
        );
        const count = (status: string) =>
          jobs.filter((j) => stateOf(j)?.status === status).length;
        const unfiled = jobs.flatMap((j) => {
          const f = currentFiling(filings.get(j.id), stateOf(j));
          return f?.gaveUp && !isFiled(j, tree.recordData.get(f.record) ?? [])
            ? [`${f.record} couldn't be filed: ${f.error}`]
            : [];
        });
        // Old failures stop mattering once the record is read, disputed or added to.
        const unread = all(attempts, "attempt").filter((a) => {
          const rec = tree.recordFiles.get(String(a.record));
          const since = rec?.unreadSince ?? "";
          return a.gaveUp && String(a.at) > since &&
            !(rec?.citation && rec.readingsLeft === 0);
        }).map((a) => `${a.record} couldn't be read: ${a.error}`);
        const toRead = stillToRead(
          jobs,
          tree.claims.flatMap((c) => c.evidence.map((e) => e.record)),
          tree.recordData,
        ).length;
        // Worded without the number, or every look would count as news.
        const pileUp = toRead > PILE
          ? [`More than ${PILE} scans are waiting to be read. See toRead.`]
          : [];
        const lists = reviewLists(tree);
        const bare = new Set(
          tree.claims.filter((c) => c.evidence.length === 0).map((c) => c.name),
        );
        const started = lists.needsWork.filter((c) => !bare.has(c.claim));
        const board = {
          toReview: lists.toReview,
          byPanel: lists.byPanel,
          onTrial: lists.onTrial,
          needsWork: started,
          notStarted: lists.needsWork.length - started.length,
          questions,
          jobs: {
            waiting: open.size,
            done: count("done"),
            gaveUp: count("gave_up"),
          },
          problems: [
            ...jobs.filter((j) => stateOf(j)?.status === "gave_up").map((j) =>
              `${j.site} ${j.method} gave up: ${stateOf(j)!.note}`
            ),
            ...unfiled,
            ...unread,
            ...pileUp,
          ],
        };
        const { maxInvestigations } = settings;
        const deadEnds = (one(await context.readModelData("tree"), "tree")
          ?.deadEnds ?? []) as Record<string, string>[];
        const openCandidates = deadEnds.filter((d) =>
          ["hot", "warm"].includes(d.rank) && !d.investigating
        );
        const untouched = unmarkedSearches(history, jobs, states);
        const mainThread = args.mainThread ??
          (await context.readResource("desk"))?.mainThread;
        const stored = await context.readResource("summary");
        const last = stored ? Summary.parse(stored) : null;
        const handles = [
          ...await saveSettings(context),
          await context.writeResource("summary", "summary", {
            ...board,
            unmarkedSearches: untouched,
            untouchedTruncated: untouched.total > MAX_UNMARKED_SEARCHES,
            resultsIn: asked.filter((d) =>
              d.specName === "investigation" &&
              isUncollected(Investigation.parse(d.attributes))
            ).map((d) => d.modelName),
            toHandOut: [...new Set(attempts.map((d) => d.modelName))]
              .flatMap((reader) =>
                openHandouts(attempts.filter((d) => d.modelName === reader))
                  .map((
                    { tasks, model, startWith, at: since, told, toldTo },
                  ) => ({
                    reader,
                    tasks,
                    model,
                    startWith,
                    since,
                    told: told !== null && toldTo === mainThread,
                  }))
              ),
            nextUp: openCandidates.slice(0, maxInvestigations).map((
              { person, name, rank, why },
            ) => ({
              person,
              name,
              rank,
              why,
            })),
            nextUpTruncated: openCandidates.length > maxInvestigations,
            toOrder: all(asked, "toGet").filter((t) =>
              !t.outcome && ["order", "in_person"].includes(String(t.access))
            ).map((t) => `${t.what} (${t.where})`),
            toRead,
            toSettle: [...tree.records].filter(([, r]) =>
              r?.problem === UNCOMPARED
            ).map(([name]) => name),
            pauses: holds.flat(),
            since: last?.at ?? null,
            news: newsSince(last, board),
            at,
          }),
        ];
        if (args.mainThread) {
          handles.push(
            await context.writeResource("desk", "desk", {
              mainThread: args.mainThread,
              at,
            }),
          );
        }
        return { dataHandles: handles };
      },
    },
    run_errands: {
      kind: "update",
      description:
        "File downloads, settle exact blind matches and wake investigators when results arrive. Swamp runs this every minute",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: Context<DeskSettings>,
      ) => {
        const [jobs, states, filings] = await Promise.all([
          loadJobs(context),
          loadStates(context),
          loadFilings(context),
        ]);
        const settings = DeskSettings.parse(context.globalArgs);
        const sites = resolveSites(settings.sites);
        const handles = await saveSettings(context);
        // Swamp caps nested runs per execution, and each filing takes up to CALLS_PER_FILING.
        const currentAt = now();
        let filed = 0;
        for (const job of jobs) {
          const name = job.fileAs?.record;
          if (!name || filed >= MAX_FILINGS_PER_RUN) continue;
          const state = current(job, states.get(job.id));
          if (state?.status !== "done") continue;
          const before = currentFiling(filings.get(job.id), state);
          if (
            before?.gaveUp ||
            (before?.notBefore != null && before.notBefore > currentAt)
          ) continue;
          const record = await context.readModelData(name);
          if (isFiled(job, record)) continue;
          filed++;
          const siteType = sites[job.site]?.modelType ??
            SITE_PRESETS[job.site]?.modelType;
          const error = await file(context, job, record, siteType);
          const tries = (before?.tries ?? 0) + 1;
          handles.push(
            await context.writeResource("filing", `filing-${job.id}`, {
              record: name,
              job: job.id,
              error,
              tries,
              notBefore: error
                ? new Date(Date.now() + backoffMinutes(tries) * 60_000)
                  .toISOString()
                : null,
              gaveUp: error !== null && tries >= MOST_FILINGS,
              at: now(),
            }),
          );
        }
        const active = (await query(context, "question")).filter((d) =>
          d.specName === "investigation" && !d.attributes.stopped
        );
        const waiting = [];
        for (const d of active) {
          const investigation = Investigation.parse(d.attributes);
          if (investigation.round >= investigation.maxRounds) continue;
          if (
            await wakeCandidate(
              context,
              d.modelName,
              investigation,
              jobs,
              states,
            )
          ) {
            waiting.push(d);
          }
        }
        // Leave space for each wake and its notifier, including a fallback.
        let room = Math.min(
          MAX_SETTLEMENTS_PER_RUN,
          SWAMP_MAX_NESTED_RUNS - filed * CALLS_PER_FILING -
            waiting.length * CALLS_PER_WAKE,
        );
        const records = Map.groupBy(
          await query(context, "record"),
          (d) => d.modelName,
        );
        for (const [name, data] of records) {
          if (room <= 0) break;
          try {
            const agreed = autoSettlement(data);
            if (!agreed) continue;
            room--;
            const result = await context.runModel({
              modelType: "@josh/genealogy/record",
              name,
              method: "settle",
              arguments: agreed,
            });
            if (!result.ok) throw new Error(result.error.message);
          } catch (error) {
            // It stays on toSettle, and a later run can try again.
            console.warn(`Couldn't auto-settle ${name}: ${error}`);
          }
        }
        const failed: string[] = [];
        for (const { modelName } of waiting) {
          try {
            const woken = await context.runModel({
              modelType: "@josh/genealogy/question",
              name: modelName,
              method: "wake",
              arguments: {},
            });
            if (!woken.ok) failed.push(`${modelName}: ${woken.error.message}`);
          } catch (error) {
            failed.push(`${modelName}: ${error}`);
          }
        }
        if (failed.length > 0) throw new Error(failed.join("\n"));
        return { dataHandles: handles };
      },
    },
  },
};
