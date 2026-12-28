// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  type Context,
  JsonObject,
  type JsonRecord,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  sha256,
} from "../../../_shared/runtime.ts";
import { jsonEqual } from "../../../_shared/domain/upgrade.ts";
import {
  combine,
  current,
  dueAt,
  FileAs,
  finished,
  Job,
  sameWork,
  State,
} from "../../../_shared/jobs.ts";
import { readDeskSettings } from "../../../_shared/desk_settings.ts";
import {
  loadHolds,
  loadJobs,
  loadStates,
} from "../../../_shared/queue_data.ts";
import { resolveSites } from "../../../_shared/site_registry.ts";

const Add = z.object({
  jobs: z.array(z.object({
    site: z.string().min(1).describe(
      "Configured site name (e.g. familysearch, fold3, web-archive, or a custom site)",
    ),
    method: z.string().describe("e.g. search or download"),
    arguments: JsonObject.describe(
      "What that site's method takes",
    ),
    urgent: z.boolean().default(false).describe("Goes ahead of the others"),
    fileAs: FileAs.optional().describe(
      "For a download: file it as this record and have it read, unless `read` is false",
    ),
  })).min(1),
  question: z.string().optional().describe("Question behavior this is for"),
  by: z.string(),
});
const Reprioritize = z.object({
  ids: z.array(z.string().min(1)).min(1).describe("Waiting job IDs to update"),
  urgent: z.boolean().describe("Set urgent flag on those waiting jobs"),
});
const RenameRecord = z.object({
  id: z.string().min(1).describe(
    "Job ID whose fileAs.record name should change",
  ),
  record: z.string().max(64).regex(/^[a-z0-9][a-z0-9-]*$/).describe(
    "New record name (at most 64 characters)",
  ),
});
const Board = z.object({
  waiting: z.number(),
  done: z.number(),
  gaveUp: z.number(),
  pauses: z.array(z.string()).describe("Sites that told us to wait"),
  jobs: z.array(z.object({
    id: z.string(),
    site: z.string(),
    method: z.string(),
    arguments: JsonObject,
    status: z.string(),
    tries: z.number(),
    notBefore: z.string().nullable(),
    note: z.string(),
    result: z.string().nullable(),
  })),
  at: z.string(),
});

/** Behavior definition for the shared site search and download job queue. */
export const behavior = {
  type: "@josh/genealogy/queue",
  version: "2026.12.27.2",
  description:
    "Searches and downloads to run. Add them and carry on: a runner for each site does the work.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description: "Version bump for open site registry support",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    job: {
      description: "One search or download to run",
      schema: Job,
      ...KEEP_EVERYTHING,
    },
    board: {
      description: "Where every job stands",
      schema: Board,
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
  },
  methods: {
    add: {
      kind: "update",
      description:
        "Add jobs. The same job twice is one job. Refused if any is not valid",
      arguments: Add,
      execute: async (args: z.infer<typeof Add>, context: Context) => {
        const [known, states, deskSettings] = await Promise.all([
          loadJobs(context),
          loadStates(context),
          readDeskSettings(context),
        ]);
        const sites = resolveSites(deskSettings?.sites);
        const board = new Map(known.map((j) => [j.id, j]));
        const waiting = (job: Job) =>
          !finished(current(job, states.get(job.id)));
        const problems: string[] = [];
        const jobs = new Map<string, Job>();
        for (const { site, method, urgent, fileAs, ...rest } of args.jobs) {
          const entry = sites[site];
          if (!entry || !entry.methods.includes(method)) {
            problems.push(`${site} has no ${method} for the queue.`);
            continue;
          }
          if (fileAs && method !== "download") {
            problems.push(`${site} ${method}: only a download can be filed.`);
            continue;
          }
          if (fileAs && fileAs.record.length > 64) {
            problems.push(
              `${site} ${method}: record name "${fileAs.record}" is ${fileAs.record.length} characters (at most 64).`,
            );
            continue;
          }
          const what: JsonRecord = { ...rest.arguments, by: args.by };
          const id = `${site}-${
            (await sha256(
              new TextEncoder().encode(sameWork(method, what)),
            )).slice(0, 10)
          }`;
          const asked: Job = {
            id,
            site,
            method,
            arguments: what,
            questions: [
              ...new Set(
                [args.question, what.question].flatMap((q) => {
                  const parsedQuestion = z.string().min(1).safeParse(q);
                  return parsedQuestion.success ? [parsedQuestion.data] : [];
                }),
              ),
            ],
            fileAs,
            urgent,
            by: args.by,
            at: now(),
          };
          const before = jobs.get(id) ?? board.get(id);
          const job = before
            ? combine(asked, before, jobs.has(id) || waiting(before))
            : asked;
          if (!jsonEqual(job, board.get(id))) {
            jobs.set(id, job);
          }
        }
        if (problems.length > 0) {
          throw new Error(`Nothing was added.\n${problems.join("\n")}`);
        }
        return {
          dataHandles: await Promise.all(
            [...jobs.values()].map((job) =>
              context.writeResource("job", `job-${job.id}`, job)
            ),
          ),
        };
      },
    },
    reprioritize: {
      kind: "update",
      description:
        "Set urgent true or false on waiting jobs so priority searches run first",
      arguments: Reprioritize,
      execute: async (
        args: z.infer<typeof Reprioritize>,
        context: Context,
      ) => {
        const [known, states] = await Promise.all([
          loadJobs(context),
          loadStates(context),
        ]);
        const board = new Map(known.map((j) => [j.id, j]));
        const handles = [];
        for (const id of new Set(args.ids)) {
          const before = board.get(id);
          if (!before || finished(current(before, states.get(id)))) continue;
          if (before.urgent === args.urgent) continue;
          handles.push(
            await context.writeResource("job", `job-${id}`, {
              ...before,
              urgent: args.urgent,
            }),
          );
        }
        return { dataHandles: handles };
      },
    },
    rename_record: {
      kind: "update",
      description:
        "Rename fileAs.record on a queued or finished download (e.g. to fix an overlong slug before filing)",
      arguments: RenameRecord,
      execute: async (
        args: z.infer<typeof RenameRecord>,
        context: Context,
      ) => {
        const known = await loadJobs(context);
        const before = known.find((j) => j.id === args.id);
        if (!before) throw new Error(`Job not found: ${args.id}`);
        if (!before.fileAs) {
          throw new Error(`Job ${args.id} has no fileAs record.`);
        }
        if (before.fileAs.record === args.record) return { dataHandles: [] };
        return {
          dataHandles: [
            await context.writeResource("job", `job-${args.id}`, {
              ...before,
              fileAs: { ...before.fileAs, record: args.record },
            }),
          ],
        };
      },
    },
    status: {
      kind: "update",
      description: "Show what is waiting, done, paused or given up on",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const [jobs, states, deskSettings] = await Promise.all([
          loadJobs(context),
          loadStates(context),
          readDeskSettings(context),
        ]);
        const sites = resolveSites(deskSettings?.sites);
        const names = [...new Set(jobs.map((j) => j.site))];
        const holds = new Map(
          await Promise.all(
            names.map(async (s) =>
              [
                s,
                await loadHolds(context, s, sites[s]?.modelType),
              ] as const
            ),
          ),
        );
        const at = now();
        const rows = jobs.map((job) => {
          const state: State | null = current(job, states.get(job.id));
          const due = dueAt(job, state, holds.get(job.site)!, sites[job.site]);
          return {
            id: job.id,
            site: job.site,
            method: job.method,
            arguments: job.arguments,
            status: state?.status ?? "waiting",
            tries: state?.tries ?? 0,
            notBefore: !finished(state) && due > at ? due : null,
            note: state?.note ?? "",
            result: state?.result ?? null,
          };
        });
        const count = (status: string) =>
          rows.filter((r) => r.status === status).length;
        return {
          dataHandles: [
            await context.writeResource("board", "board", {
              waiting: count("waiting"),
              done: count("done"),
              gaveUp: count("gave_up"),
              pauses: [...holds].flatMap(([site, held]) =>
                Object.entries(held).filter(([, until]) => until > at)
                  .map(([what, until]) => `${site}: no ${what} until ${until}`)
              ),
              jobs: rows,
              at,
            }),
          ],
        };
      },
    },
  },
};
