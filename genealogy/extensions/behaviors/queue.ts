import { z } from "npm:zod@4";
import { type Context, KEEP_EVERYTHING, now, sha256 } from "./_lib/runtime.ts";
import {
  combine,
  current,
  dueAt,
  FileAs,
  finished,
  Job,
  sameWork,
  State,
} from "./_lib/jobs.ts";
import { loadHolds, loadJobs, loadStates } from "./_lib/queue_data.ts";
import { SITES } from "./_lib/sites.ts";

const Add = z.object({
  jobs: z.array(z.object({
    site: z.string().describe(Object.keys(SITES).join(", ")),
    method: z.string().describe("e.g. search or download"),
    arguments: z.record(z.string(), z.unknown()).describe(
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
const Board = z.object({
  waiting: z.number(),
  done: z.number(),
  gaveUp: z.number(),
  pauses: z.array(z.string()).describe("Sites that told us to wait"),
  jobs: z.array(z.object({
    id: z.string(),
    site: z.string(),
    method: z.string(),
    arguments: z.record(z.string(), z.unknown()),
    status: z.string(),
    tries: z.number(),
    notBefore: z.string().nullable(),
    note: z.string(),
    result: z.string().nullable(),
  })),
  at: z.string(),
});

export const behavior = {
  type: "@josh/genealogy/queue",
  version: "2026.12.26.1",
  description:
    "Searches and downloads to run. Add them and carry on: a runner for each site does the work.",
  globalArguments: z.object({}),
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
        const [known, states] = await Promise.all([
          loadJobs(context),
          loadStates(context),
        ]);
        const board = new Map(known.map((j) => [j.id, j]));
        const waiting = (job: Job) =>
          !finished(current(job, states.get(job.id)));
        const problems: string[] = [];
        const jobs = new Map<string, Job>();
        for (const { site, method, urgent, fileAs, ...rest } of args.jobs) {
          const schema = SITES[site]?.jobs[method];
          if (!schema) {
            problems.push(`${site} has no ${method} for the queue.`);
            continue;
          }
          const parsed = schema.safeParse({ ...rest.arguments, by: args.by });
          if (!parsed.success) {
            problems.push(
              `${site} ${method}: ${z.prettifyError(parsed.error)}`,
            );
            continue;
          }
          if (fileAs && method !== "download") {
            problems.push(`${site} ${method}: only a download can be filed.`);
            continue;
          }
          const what = parsed.data as Record<string, unknown>;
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
            questions: args.question ? [args.question] : [],
            fileAs,
            urgent,
            by: args.by,
            at: now(),
          };
          const before = jobs.get(id) ?? board.get(id);
          const job = before
            ? combine(asked, before, jobs.has(id) || waiting(before))
            : asked;
          if (JSON.stringify(job) !== JSON.stringify(board.get(id))) {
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
    status: {
      kind: "update",
      description: "Show what is waiting, done, paused or given up on",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const [jobs, states] = await Promise.all([
          loadJobs(context),
          loadStates(context),
        ]);
        const names = [...new Set(jobs.map((j) => j.site))];
        const holds = new Map(
          await Promise.all(
            names.map(async (s) => [s, await loadHolds(context, s)] as const),
          ),
        );
        const at = now();
        const rows = jobs.map((job) => {
          const state: State | null = current(job, states.get(job.id));
          const due = dueAt(job, state, holds.get(job.site)!);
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
