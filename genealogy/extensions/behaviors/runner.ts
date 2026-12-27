// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
} from "./_lib/runtime.ts";
import { current, nextUp, type Ran, settle, State } from "./_lib/jobs.ts";
import { loadHolds, loadJobs, loadStates } from "./_lib/queue_data.ts";
import { SITES } from "./_lib/sites.ts";

const Work = z.object({
  minutes: z.number().min(0).max(60).default(4).describe(
    "Start nothing new after this long",
  ),
});
/** Swamp allows 100 nested runs. */
const MOST_JOBS = 80;

/** Behavior definition for a per-site queue runner that executes due jobs sequentially. */
export const behavior = {
  type: "@josh/genealogy/runner",
  version: "2026.12.27.1",
  description:
    "Does one site's queued jobs, one at a time. Name it after the site: runner-fold3.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.1",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    state: {
      description: "Where one job stands: tries, next try, and what came back",
      schema: State,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    work: {
      kind: "update",
      description:
        "Run what is due, one job at a time. Retries wait for the next run",
      arguments: Work,
      execute: async (args: z.infer<typeof Work>, context: Context) => {
        const name = context.definition.name.replace(/^runner-/, "");
        const site = SITES[name];
        if (!site) {
          throw new Error(
            `Name this runner-<site>, with one of: ${
              Object.keys(SITES).join(", ")
            }.`,
          );
        }
        const deadline = Date.now() + args.minutes * 60_000;
        const states = await loadStates(context);
        const handles = [];
        // Swamp saves each state once per run, so a retry waits for the next.
        const ranNow = new Set<string>();
        while (ranNow.size < MOST_JOBS) {
          // Read again each time, so jobs added meanwhile are picked up.
          const jobs = (await loadJobs(context)).filter((j) =>
            j.site === name && !ranNow.has(j.id)
          );
          const job = nextUp(
            jobs,
            states,
            await loadHolds(context, name),
            new Date(),
          );
          if (!job || (ranNow.size > 0 && Date.now() > deadline)) break;
          ranNow.add(job.id);
          const result = await context.runModel({
            modelType: site.type,
            name,
            method: job.method,
            arguments: job.arguments,
          });
          let ran: Ran;
          if (result.ok) {
            const saved = new Set(result.resources.map((r) => r.name));
            const data = await context.readModelData(name);
            ran = { ok: true, saved: data.filter((d) => saved.has(d.name)) };
          } else ran = { ok: false, error: result.error.message };
          const state = settle(
            job,
            current(job, states.get(job.id)),
            ran,
            new Date(),
          );
          // A repeat of a finished job saves nothing new. Point to the old result.
          state.result ??= states.get(job.id)?.result ?? null;
          states.set(job.id, state);
          handles.push(
            await context.writeResource("state", `state-${job.id}`, state),
          );
        }
        return { dataHandles: handles };
      },
    },
  },
};
