// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  one,
  slug,
} from "../../../_shared/runtime.ts";
import {
  Investigation,
  loadItems,
  readyToWake,
  wakeCandidate,
  wakeMessage,
} from "../../../_shared/investigation.ts";
import {
  readDeskSettings,
  savedSettings,
} from "../../../_shared/desk_settings.ts";
import { notifierFor } from "../../../_shared/notifier.ts";
import { completedSearch, savedSearches } from "../../../_shared/history.ts";
import { current } from "../../../_shared/jobs.ts";
import { loadJobs, loadStates } from "../../../_shared/queue_data.ts";
import {
  Likely,
  notColdYet,
  RECHECK_DAYS,
  workLeft,
} from "../../../_shared/leads.ts";
import {
  resolveSites,
  searchableSites,
} from "../../../_shared/site_registry.ts";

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
  admittedByDesk: z.boolean().optional().describe(
    "Set by desk.assign_investigation once admission checks passed under the desk lock",
  ),
});
const Wait = z.object({ by: z.string() });

/** An expired hold is no hold, so a stopped agent never locks a question. */
export function holder(q: Question, at: string): string | null {
  return q.takenBy && q.takenUntil && q.takenUntil > at ? q.takenBy : null;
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

async function investigation(context: Context) {
  const stored = await context.readResource("investigation");
  return stored ? Investigation.parse(stored) : null;
}
const saveInvestigation = (context: Context, i: Investigation) =>
  context.writeResource("investigation", "investigation", { ...i, at: now() });
/** Free the investigator's place when the question is put down. */
async function stop(context: Context, why: string) {
  const i = await investigation(context);
  return i && !i.stopped
    ? [await saveInvestigation(context, { ...i, waitingFor: [], stopped: why })]
    : [];
}

/** Behavior definition for a genealogy research question, leads, candidates, and investigator wakes. */
export const behavior = {
  type: "@josh/genealogy/question",
  version: "2026.12.27.2",
  description:
    "One thing we want to know: candidates, leads, records to get, and who is working on it.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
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
        if (await context.readResource("question")) await load(context, "");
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
      description: "Stop work, and say what blocks it if something does",
      arguments: Release,
      execute: async (args: z.infer<typeof Release>, context: Context) => ({
        dataHandles: [
          await save(context, {
            ...await load(context, args.by),
            status: args.blockedBy ? "blocked" : "open",
            note: args.blockedBy ?? "",
            takenBy: null,
            takenUntil: null,
          }),
          ...await stop(context, args.blockedBy ?? "Released"),
        ],
      }),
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
        const sitesWithCompletedSearch = new Set(
          completedSearches.map((item) =>
            String(item.attributes.site ?? item.modelName)
          ),
        );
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
          } else if (sitesWithCompletedSearch.has(job.site)) {
            // Only credit a zero-resource "already saved" run when a real
            // completed search resource exists for that site.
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
          ...skipped.length ? [`Not searched: ${skipped.join(", ")}`] : [],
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
        "Record who is investigating and how to reach them. Prefer desk.assign_investigation for serialized admission under the desk lock",
      arguments: Assign,
      execute: async (args: z.infer<typeof Assign>, context: Context) => {
        const { about } = await load(context);
        if (!args.admittedByDesk) {
          const ofQuestions = (spec: string) =>
            context.queryData(
              `modelType == "@josh/genealogy/question" && specName == "${spec}" && dataType == "resource"`,
            );
          const others = (await ofQuestions("investigation")).filter((d) =>
            d.modelName !== context.definition.name &&
            !Investigation.parse(d.attributes).stopped
          ).map((d) => d.modelName);
          for (
            const { modelName, attributes } of await ofQuestions("question")
          ) {
            if (!others.includes(modelName)) continue;
            const shared = Question.parse(attributes).about
              .filter((person) => about.includes(person));
            if (shared.length > 0) {
              throw new Error(
                `${modelName} is already being investigated and is also about ${
                  shared.join(" and ")
                }. Wait for it, or add this to it as a lead.`,
              );
            }
          }
          const { maxInvestigations } = await savedSettings(context);
          if (others.length >= maxInvestigations) {
            throw new Error(
              `Already investigating ${
                others.join(" and ")
              }. Release one before starting another, or raise the desk's maxInvestigations.`,
            );
          }
        }
        const before = await investigation(context);
        return {
          dataHandles: [
            await saveInvestigation(context, {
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
            }),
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
        const i = await investigation(context);
        if (!i) throw new Error("No thread is assigned to this question.");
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
        if (i.round >= i.maxRounds) {
          const stopped = `Reached its limit of ${i.maxRounds} rounds`;
          await saveInvestigation(context, { ...i, waitingFor: [], stopped });
          throw new Error(
            `${stopped}. Release the question and report what you found.`,
          );
        }
        return {
          dataHandles: [
            await saveInvestigation(context, {
              ...i,
              waitingFor,
              assignedAt: i.assignedAt ?? i.at,
              lastWake: i.lastWake?.to === "nobody" ? null : i.lastWake,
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
        const i = await investigation(context);
        if (!i || i.stopped || i.round >= i.maxRounds) {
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
          i,
          jobs,
          states,
        );
        if (!found) return { dataHandles: [] };
        const wanted = jobs.filter((j) =>
          i.waitingFor.includes(j.id) || found.ids.has(j.id)
        );
        const items = await loadItems(context, wanted, states);
        const { early } = found;
        if (!early && !readyToWake(items, new Date())) {
          return { dataHandles: [] };
        }
        // A finished search needn't wait hours for a scan. Keep the rest
        // of the explicit wait, so it can still wake us when it finishes.
        const round = i.round + 1;
        const waitingFor = early && round < i.maxRounds
          ? items.filter((x) => x.stage !== "finished").map((x) => x.job.id)
          : [];
        const next = {
          ...i,
          waitingFor,
          assignedAt: i.assignedAt ?? i.at,
          reportedSearches: found.reported,
        };
        const desk = one(await context.readModelData("desk"), "desk");
        const mainNow = String(desk?.mainThread ?? i.mainThread);
        const { notifier: config, repository } = await savedSettings(context);
        const repoDir = repository ?? context.repoDir;
        const news = wakeMessage(
          name,
          round,
          i.maxRounds,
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
        const moved = mainNow !== i.mainThread;
        let error = moved
          ? "the investigator belongs to an earlier main thread"
          : await notifier.send({
            to: i.childThread,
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
              `${news}\n\nThis came to you because ${error}. Start a new investigator for ${name} from what is saved, then run assign.`,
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
