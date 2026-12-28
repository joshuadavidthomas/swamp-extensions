// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
} from "../../../_shared/runtime.ts";
import { readDeskSettings } from "../../../_shared/desk_settings.ts";
import {
  current,
  nextUp,
  type Ran,
  RunSummary,
  settle,
  State,
  summarizeBatch,
} from "../../../_shared/jobs.ts";
import {
  loadHolds,
  loadJobs,
  loadStates,
} from "../../../_shared/queue_data.ts";
import { resolveSites, SITE_PRESETS } from "../../../_shared/site_registry.ts";

const GlobalArgs = z.object({
  site: z.string().min(1).optional().describe(
    "Site behavior name (defaults to the suffix after runner- in this behavior's name)",
  ),
  modelType: z.string().min(1).optional().describe(
    "Swamp behavior type to invoke (defaults to the desk's site registry entry or @josh/genealogy/<site>)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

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
  version: "2026.12.27.2",
  description:
    "Does one site's queued jobs, one at a time. Name it runner-<site> or configure site/modelType explicitly.",
  globalArguments: GlobalArgs,
  upgrades: [
    {
      toVersion: "2026.12.27.2",
      description:
        "Add optional site and modelType globalArguments for custom archive behaviors",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    state: {
      description: "Where one job stands: tries, next try, and what came back",
      schema: State,
      ...KEEP_EVERYTHING,
    },
    run: {
      description: "Summary of the most recent runner batch",
      schema: RunSummary,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    work: {
      kind: "update",
      description:
        "Run what is due, one job at a time. Retries wait for the next run",
      arguments: Work,
      execute: async (
        args: z.infer<typeof Work>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs ?? {});
        const deskSettings = await readDeskSettings(context);
        const sites = resolveSites(deskSettings?.sites);
        const name = settings.site ??
          context.definition.name.replace(/^runner-/, "");
        const entry = sites[name] ?? SITE_PRESETS[name];
        const modelType = settings.modelType ?? entry?.modelType;
        if (!modelType) {
          throw new Error(
            `Unknown site "${name}". Name this runner-<site> for a configured site (${
              Object.keys(sites).join(", ")
            }) or set modelType in globalArguments.`,
          );
        }
        const deadline = Date.now() + args.minutes * 60_000;
        const states = await loadStates(context);
        const handles = [];
        // Swamp saves each state once per run, so a retry waits for the next.
        const ranNow = new Set<string>();
        let succeeded = 0;
        let deferred = 0;
        let failed = 0;
        const errors: string[] = [];
        while (ranNow.size < MOST_JOBS) {
          // Read again each time, so jobs added meanwhile are picked up.
          const jobs = (await loadJobs(context)).filter((j) =>
            j.site === name && !ranNow.has(j.id)
          );
          const job = nextUp(
            jobs,
            states,
            await loadHolds(context, name, modelType),
            new Date(),
            entry,
          );
          if (!job || (ranNow.size > 0 && Date.now() > deadline)) break;
          ranNow.add(job.id);
          const result = await context.runModel({
            modelType,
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
          const prior = current(job, states.get(job.id));
          const state = settle(job, prior, ran, new Date());
          // A repeat of a finished job saves nothing new. Point to the old result.
          state.result ??= states.get(job.id)?.result ?? null;
          states.set(job.id, state);
          if (state.status === "done") {
            succeeded++;
          } else if (state.tries === (prior?.tries ?? 0)) {
            deferred++;
          } else {
            failed++;
            if (state.note) errors.push(`${job.id}: ${state.note}`);
          }
          handles.push(
            await context.writeResource("state", `state-${job.id}`, state),
          );
        }
        handles.push(
          await context.writeResource(
            "run",
            "run-last",
            summarizeBatch({
              attempted: ranNow.size,
              succeeded,
              deferred,
              failed,
              errors,
              at: now(),
            }),
          ),
        );
        return { dataHandles: handles };
      },
    },
  },
};
