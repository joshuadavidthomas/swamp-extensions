// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  JsonObject,
  type JsonRecord,
  KEEP_EVERYTHING,
  now,
  one,
  slug,
} from "../../_shared/runtime.ts";
import {
  Investigation,
  loadItems,
  readyToWake,
  wakeCandidate,
  wakeMessage,
} from "../../_shared/investigation.ts";
import {
  readDeskSettings,
  savedSettings,
} from "../../_shared/desk_settings.ts";
import { notifierFor } from "../../_shared/notifier.ts";
import { completedSearch, savedSearches } from "../../_shared/history.ts";
import { current, type Job } from "../../_shared/jobs.ts";
import { loadJobs, loadStates } from "../../_shared/queue_data.ts";
import {
  Likely,
  notColdYet,
  RECHECK_DAYS,
  workLeft,
} from "../../_shared/leads.ts";
import { resolveSites, searchableSites } from "../../_shared/site_registry.ts";

const Question = z.object({
  asks: z.string(),
  about: z.array(z.string()).default([]).describe("People it is about"),
  status: z.enum(["open", "in_progress", "blocked", "cold", "answered"])
    .describe("blocked: the owner can move it. cold: nobody can, for now"),
  note: z.string().default("").describe(
    "What blocks it, why it is cold, or the answer",
  ),
  claims: z.array(z.string()).default([]).describe("Claims that answer it"),
  takenBy: z.string().nullable(),
  takenUntil: z.string().nullable(),
  at: z.string(),
});
type Question = z.infer<typeof Question>;

const Candidate = z.object({
  id: z.string(),
  who: z.string().describe("A person, or a name in a record"),
  note: z.string().describe("Why they might be the answer"),
  claim: z.string().optional().describe("The claim that settles this one"),
});
const Lead = z.object({
  id: z.string(),
  what: z.string(),
  from: z.string().describe("Where the lead came from"),
  promise: Likely.default("medium").describe(
    "high: a known record likely to name the answer. low: a guess, or only a shared name",
  ),
  outcome: z.string().default("").describe("Empty while still open"),
  at: z.string(),
});
const AddLead = z.object({
  id: z.string(),
  what: z.string(),
  from: z.string().describe("Where the lead came from"),
  promise: z.enum(["high", "medium", "low"]).optional().describe(
    "high: a known record likely to name the answer. medium, if left out. low: a guess, or only a shared name",
  ),
  outcome: z.string().default("").describe("Empty while still open"),
});
const AddToGet = z.object({
  id: z.string(),
  what: z.string().describe("The exact record"),
  where: z.string().describe("Film, reel, book and page, or web address"),
  access: z.enum(["open", "browser", "order", "in_person"]),
  site: z.string().optional(),
  retryAfter: z.string().optional().describe("Set when a site refused us"),
  outcome: z.string().default("").describe("Empty while still wanted"),
});
const ToGet = AddToGet.extend({ at: z.string() });

const Open = z.object({
  asks: z.string(),
  about: z.array(z.string()).default([]).describe("People it is about"),
});
const Take = z.object({
  by: z.string(),
  hours: z.number().positive().max(72).default(4),
});
const Release = z.object({
  by: z.string(),
  blockedBy: z.string().optional().describe(
    "What only the owner can do. Leave out if anyone can carry on",
  ),
});
const GoCold = z.object({
  by: z.string(),
  why: z.string().min(1).describe(
    "e.g. the courthouse burned in 1864, and no later record names parents",
  ),
  warmedBy: z.string().min(1).describe("What would be worth coming back for"),
  skipped: z.array(z.object({
    site: z.string(),
    why: z.string().min(1).describe(
      "e.g. it starts in 1850, and they died in 1823",
    ),
  })).default([]).describe("Sites not searched, because they can't help"),
});
const Answer = z.object({
  by: z.string(),
  answer: z.string().min(1),
  claims: z.array(z.string()).min(1),
});

const Assign = z.object({
  mainThread: z.string().describe("Where to reach the owner's thread"),
  childThread: z.string().describe("Where to reach the investigator"),
  maxRounds: z.number().int().min(1).max(20).default(6).describe(
    "Wakes before stopping and reporting back",
  ),
});

const META_JOB_ARGS = new Set(["by", "question", "again", "limit"]);

function jobMatchesSearch(job: Job, searchAttrs: JsonRecord): boolean {
  const parsedFields = JsonObject.safeParse(searchAttrs.fields);
  if (!parsedFields.success) return false;
  const fields = parsedFields.data;
  const queryEntries = Object.entries(job.arguments).filter(([k, v]) =>
    !META_JOB_ARGS.has(k) && v !== undefined && v !== null &&
    String(v).trim() !== ""
  );
  if (queryEntries.length === 0) return false;
  return queryEntries.every(([k, v]) => {
    const actual = fields[k];
    return actual !== undefined && actual !== null &&
      String(actual).trim().toLowerCase() === String(v).trim().toLowerCase();
  });
}
const Wait = z.object({ by: z.string() });

/** An expired hold is no hold, so a stopped agent never locks a question. */
export function holder(q: Question, at: string): string | null {
  return q.takenBy && q.takenUntil && q.takenUntil > at ? q.takenBy : null;
}

async function assertUnheld(context: Context): Promise<void> {
  const stored = await context.readResource("question");
  if (!stored) return;
  const question = Question.parse(stored);
  const held = holder(question, now());
  if (held) {
    throw new Error(`${held} is working on this until ${question.takenUntil}.`);
  }
}

async function load(context: Context, by?: string): Promise<Question> {
  const stored = await context.readResource("question");
  if (!stored) throw new Error("Open the question first.");
  const question = Question.parse(stored);
  const held = holder(question, now());
  if (by !== undefined && held && held !== by) {
    throw new Error(`${held} is working on this until ${question.takenUntil}.`);
  }
  return question;
}
const save = (context: Context, question: Question) =>
  context.writeResource("question", "question", { ...question, at: now() });

async function loadInvestigation(context: Context) {
  const stored = await context.readResource("investigation");
  return stored ? Investigation.parse(stored) : null;
}
const saveInvestigation = (
  context: Context,
  investigation: Investigation,
) =>
  context.writeResource("investigation", "investigation", {
    ...investigation,
    at: now(),
  });
/** Free the investigator's place when the question is put down. */
async function stop(context: Context, why: string) {
  const investigation = await loadInvestigation(context);
  return investigation && !investigation.stopped
    ? [
      await saveInvestigation(context, {
        ...investigation,
        reservationId: investigation.reservationId,
        waitingFor: [],
        stopped: why,
      }),
    ]
    : [];
}

/** Behavior definition for a genealogy research question, leads, candidates, and investigator wakes. */
export const behavior = {
  type: "@josh/genealogy/question",
  version: "2026.12.27.1",
  description:
    "One thing we want to know: candidates, leads, records to get, and who is working on it.",
  globalArguments: z.object({}),
  resources: {
    question: {
      description: "What we want to know and where it stands",
      schema: Question,
      ...KEEP_EVERYTHING,
    },
    investigation: {
      description: "Who is investigating, and which jobs they are waiting for",
      schema: Investigation,
      ...KEEP_EVERYTHING,
    },
    candidate: {
      description: "A possible answer",
      schema: Candidate,
      ...KEEP_EVERYTHING,
    },
    lead: {
      description: "Something to follow up",
      schema: Lead,
      ...KEEP_EVERYTHING,
    },
    toGet: {
      description: "An exact record to get",
      schema: ToGet,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    open: {
      kind: "update",
      description: "Ask the question, or open it again",
      arguments: Open,
      execute: async (args: z.infer<typeof Open>, context: Context) => {
        await assertUnheld(context);
        return {
          dataHandles: [
            await save(context, {
              ...args,
              status: "open",
              note: "",
              claims: [],
              takenBy: null,
              takenUntil: null,
              at: "",
            }),
          ],
        };
      },
    },
    take: {
      kind: "update",
      description:
        "Start work, so nobody else does. The hold runs out by itself",
      arguments: Take,
      execute: async (args: z.infer<typeof Take>, context: Context) => {
        const question = await load(context, args.by);
        if (question.status === "answered") {
          throw new Error(`Already answered: ${question.note}`);
        }
        return {
          dataHandles: [
            await save(context, {
              ...question,
              status: "in_progress",
              takenBy: args.by,
              takenUntil: new Date(Date.now() + args.hours * 3_600_000)
                .toISOString(),
            }),
          ],
        };
      },
    },
    release: {
      kind: "update",
      description:
        "Stop work, and say what blocks it if something does. Refuses blockedBy while free online records in to_get are still unfetched",
      arguments: Release,
      execute: async (args: z.infer<typeof Release>, context: Context) => {
        const question = await load(context, args.by);
        if (args.blockedBy) {
          const work = workLeft(
            context.definition.name,
            await context.readModelData(context.definition.name),
            now(),
          );
          if (work && work.online.length > 0) {
            throw new Error(
              `Cannot block for the owner while free online records are still unfetched (queue/fetch them first, or close/reclassify them in to_get):\n${
                work.online.map((r) => `- ${r}`).join("\n")
              }`,
            );
          }
        }
        return {
          dataHandles: [
            await save(context, {
              ...question,
              status: args.blockedBy ? "blocked" : "open",
              note: args.blockedBy ?? "",
              takenBy: null,
              takenUntil: null,
            }),
            ...await stop(context, args.blockedBy ?? "Released"),
          ],
        };
      },
    },
    go_cold: {
      kind: "update",
      description:
        "Park a question nobody can move for now. Refused while there is a lead, a record, a site or a public tree left to try",
      arguments: GoCold,
      execute: async (args: z.infer<typeof GoCold>, context: Context) => {
        const question = await load(context, args.by);
        const name = context.definition.name;
        const cutoff = new Date(Date.now() - RECHECK_DAYS * 86_400_000)
          .toISOString();
        const trees = [];
        for (const person of question.about) {
          const checks = all(await context.readModelData(person), "treeCheck");
          if (!checks.some((c) => String(c.at) > cutoff)) trees.push(person);
        }
        const [allSearches, jobs, states, deskSettings] = await Promise.all([
          savedSearches(context),
          loadJobs(context),
          loadStates(context),
          readDeskSettings(context),
        ]);
        const completedSearches = allSearches.filter(completedSearch);
        const queuedResults = new Set<string>();
        const searchedSites = new Set<string>();
        for (const job of jobs) {
          if (
            !job.questions.includes(name) ||
            job.method === "download" || Boolean(job.fileAs)
          ) continue;
          const state = current(job, states.get(job.id));
          if (state?.status !== "done") continue;
          if (state.result) {
            queuedResults.add(`${job.site}/${state.result}`);
          } else if (
            completedSearches.some((item) =>
              String(item.attributes.site ?? item.modelName) === job.site &&
              jobMatchesSearch(job, item.attributes)
            )
          ) {
            // Only credit a zero-resource "already saved" run when a completed
            // search on that site actually matches this job's query fields.
            searchedSites.add(job.site);
          }
        }
        for (const item of completedSearches) {
          const s = item.attributes;
          if (
            s.question === name ||
            queuedResults.has(`${item.modelName}/${item.name}`)
          ) {
            searchedSites.add(String(s.site ?? item.modelName));
          }
        }
        const places = searchableSites(resolveSites(deskSettings?.sites));
        const problems = notColdYet({
          work: workLeft(name, await context.readModelData(name), now())!,
          trees,
          searched: searchedSites,
          skipped: args.skipped.map((s) => s.site),
          sites: places,
        });
        if (problems.length > 0) {
          throw new Error(
            `Not cold yet:\n${problems.map((p) => `- ${p}`).join("\n")}`,
          );
        }
        const skipped = args.skipped.map((s) => `${s.site} (${s.why})`);
        const note = [
          args.why,
          `Come back for: ${args.warmedBy}`,
          ...(skipped.length > 0
            ? [`Not searched: ${skipped.join(", ")}`]
            : []),
        ].join(" ");
        return {
          dataHandles: [
            await save(context, {
              ...question,
              status: "cold",
              note,
              takenBy: null,
              takenUntil: null,
            }),
            ...await stop(context, "Gone cold"),
          ],
        };
      },
    },
    answer: {
      kind: "update",
      description: "Record the answer and the claims that carry it",
      arguments: Answer,
      execute: async (args: z.infer<typeof Answer>, context: Context) => ({
        dataHandles: [
          await save(context, {
            ...await load(context, args.by),
            status: "answered",
            note: args.answer,
            claims: args.claims,
            takenBy: null,
            takenUntil: null,
          }),
          ...await stop(context, "Answered"),
        ],
      }),
    },
    assign: {
      kind: "update",
      description:
        "Record who is investigating and how to reach them. Must be admitted through desk.assign_investigation when a desk is configured",
      arguments: Assign,
      execute: async (args: z.infer<typeof Assign>, context: Context) => {
        await load(context);
        const before = await loadInvestigation(context);
        const deskData = await context.readModelData("desk");
        const hasDesk = deskData.some((d) =>
          d.specName === "desk" || d.specName === "settings" ||
          d.specName === "reservation"
        );
        const reservation = deskData.find((d) => {
          if (
            d.specName !== "reservation" ||
            d.name !== "reservation-active" ||
            d.attributes.status !== "open" ||
            d.attributes.question !== context.definition.name ||
            d.attributes.mainThread !== args.mainThread ||
            d.attributes.childThread !== args.childThread ||
            d.attributes.maxRounds !== args.maxRounds
          ) return false;
          const id = z.string().min(1).safeParse(d.attributes.reservationId);
          return id.success && id.data !== before?.reservationId;
        });
        if (hasDesk && !reservation) {
          throw new Error(
            "Use desk.assign_investigation to assign an investigator so maxInvestigations and overlapping people are serialized under the desk lock.",
          );
        }
        const reservationId = reservation
          ? z.string().min(1).parse(reservation.attributes.reservationId)
          : undefined;
        const nextInvestigation: Investigation = {
          mainThread: args.mainThread,
          childThread: args.childThread,
          maxRounds: args.maxRounds,
          round: 1,
          assignedAt: now(),
          // Work already queued still wakes whoever takes over.
          waitingFor: before?.waitingFor ?? [],
          lastWake: null,
          stopped: null,
          at: "",
        };
        if (reservationId) nextInvestigation.reservationId = reservationId;
        return {
          dataHandles: [
            await saveInvestigation(context, nextInvestigation),
          ],
        };
      },
    },
    wait: {
      kind: "update",
      description:
        "For the investigator: wake me when this question's jobs are finished. Then end your turn",
      arguments: Wait,
      execute: async (args: z.infer<typeof Wait>, context: Context) => {
        await load(context, args.by);
        const investigation = await loadInvestigation(context);
        if (!investigation) {
          throw new Error("No thread is assigned to this question.");
        }
        const mine = (await loadJobs(context)).filter((j) =>
          j.questions.includes(context.definition.name)
        );
        const items = await loadItems(context, mine);
        const waitingFor = items.filter((x) => x.stage !== "finished").map((
          x,
        ) => x.job.id);
        if (waitingFor.length === 0) {
          throw new Error("Nothing is outstanding, so carry on.");
        }
        if (investigation.round >= investigation.maxRounds) {
          const stopped =
            `Reached its limit of ${investigation.maxRounds} rounds`;
          await saveInvestigation(context, {
            ...investigation,
            waitingFor: [],
            stopped,
          });
          throw new Error(
            `${stopped}. Release the question and report what you found.`,
          );
        }
        return {
          dataHandles: [
            await saveInvestigation(context, {
              ...investigation,
              waitingFor,
              assignedAt: investigation.assignedAt ?? investigation.at,
              lastWake: investigation.lastWake?.to === "nobody"
                ? null
                : investigation.lastWake,
              stopped: null,
            }),
          ],
        };
      },
    },
    wake: {
      kind: "update",
      description:
        "Tell the investigator when searches finish or the rest of their work is ready. Swamp runs this. Safe to repeat",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const investigation = await loadInvestigation(context);
        if (
          !investigation || investigation.stopped ||
          investigation.round >= investigation.maxRounds
        ) {
          return { dataHandles: [] };
        }
        const name = context.definition.name;
        const [jobs, states] = await Promise.all([
          loadJobs(context),
          loadStates(context),
        ]);
        const found = await wakeCandidate(
          context,
          name,
          investigation,
          jobs,
          states,
        );
        if (!found) return { dataHandles: [] };
        const wanted = jobs.filter((j) =>
          investigation.waitingFor.includes(j.id) || found.ids.has(j.id)
        );
        const items = await loadItems(context, wanted, states);
        const { early } = found;
        if (!early && !readyToWake(items, new Date())) {
          return { dataHandles: [] };
        }
        // A finished search needn't wait hours for a scan. Keep the rest
        // of the explicit wait, so it can still wake us when it finishes.
        const round = investigation.round + 1;
        const waitingFor = early && round < investigation.maxRounds
          ? items.filter((x) => x.stage !== "finished").map((x) => x.job.id)
          : [];
        const next = {
          ...investigation,
          waitingFor,
          assignedAt: investigation.assignedAt ?? investigation.at,
          reportedSearches: found.reported,
        };
        const desk = one(await context.readModelData("desk"), "desk");
        const mainNow = String(desk?.mainThread ?? investigation.mainThread);
        const { notifier: config, repository } = await savedSettings(context);
        const repoDir = repository ?? context.repoDir;
        const news = wakeMessage(
          name,
          round,
          investigation.maxRounds,
          early ? items.filter((x) => x.stage === "finished") : items,
          repoDir,
          found.notes,
        );
        const notifier = notifierFor(config, { ...context, repoDir });
        if (!notifier) {
          return {
            dataHandles: [
              await saveInvestigation(context, {
                ...next,
                round,
                lastWake: {
                  at: now(),
                  to: "nobody",
                  note: news,
                  moreComing: waitingFor.length > 0,
                },
              }),
            ],
          };
        }
        const moved = mainNow !== investigation.mainThread;
        let error = moved
          ? "the investigator belongs to an earlier main thread"
          : await notifier.send({
            to: investigation.childThread,
            role: "investigator",
            question: name,
            message: news,
          });
        const to = error === null ? "investigator" : "main";
        if (error !== null) {
          const failed = await notifier.send({
            to: mainNow,
            role: "main",
            question: name,
            message:
              `${news}\n\nThis came to you because ${error}. Start a new investigator for ${name} from what is saved, then run desk assign_investigation.`,
          });
          // Still waiting, so the next run tries again.
          if (failed) throw new Error(`Nobody could be told: ${failed}`);
          error = `Told the main thread: ${error}`;
        }
        return {
          dataHandles: [
            await saveInvestigation(context, {
              ...next,
              round,
              lastWake: { at: now(), to, note: error ?? "" },
              // Nobody is on it until assign runs again, so free the place.
              stopped: error,
            }),
          ],
        };
      },
    },
    add_candidate: {
      kind: "update",
      description: "Add or update a possible answer",
      arguments: Candidate,
      execute: async (args: z.infer<typeof Candidate>, context: Context) => ({
        dataHandles: [
          await context.writeResource(
            "candidate",
            `candidate-${slug(args.id)}`,
            args,
          ),
        ],
      }),
    },
    add_lead: {
      kind: "update",
      description: "Add a lead, or close it by giving the outcome",
      arguments: AddLead,
      execute: async (args: z.infer<typeof AddLead>, context: Context) => {
        const name = `lead-${slug(args.id)}`;
        const saved = await context.readResource(name);
        return {
          dataHandles: [
            await context.writeResource("lead", name, {
              ...args,
              // Closing a lead shouldn't lose how good it looked.
              promise: args.promise ?? saved?.promise ?? "medium",
              at: now(),
            }),
          ],
        };
      },
    },
    add_to_get: {
      kind: "update",
      description: "Add an exact record to get, or close it with the outcome",
      arguments: AddToGet,
      execute: async (
        args: z.infer<typeof AddToGet>,
        context: Context,
      ) => ({
        dataHandles: [
          await context.writeResource("toGet", `to-get-${slug(args.id)}`, {
            ...args,
            at: now(),
          }),
        ],
      }),
    },
  },
};
