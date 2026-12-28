import { z } from "npm:zod@4";
import {
  upgradeCitation,
  upgradeProfile,
} from "../../../_shared/domain/upgrade.ts";
import {
  type Context,
  JsonObject,
  type JsonRecord,
  keepAttributes,
} from "../../../_shared/runtime.ts";

/** Drafts only. Evidence, readings and sign-offs need someone to look first. */
const ALLOWED = {
  person: ["draft"],
  claim: ["propose"],
  record: ["cite", "may_be_about", "attach"],
  question: ["open", "add_candidate", "add_lead", "add_to_get"],
  chronicle: ["write"],
} as const;
const allowedFor = (type: string): readonly string[] | undefined =>
  Object.hasOwn(ALLOWED, type)
    ? ALLOWED[type as keyof typeof ALLOWED]
    : undefined;
const NAMES_PEOPLE = ["may_be_about", "write"];
/**
 * A person's events name records, and stories name both. So records are saved
 * first, then people, then whatever points to people.
 */
function phaseOf(step: z.infer<typeof Step>): 0 | 1 | 2 {
  if (NAMES_PEOPLE.includes(step.method)) return 2;
  if (step.type === "person") return 1;
  return 0;
}
const Step = z.object({
  type: z.string().describe("person, claim, record, question or chronicle"),
  name: z.string(),
  method: z.string(),
  arguments: JsonObject,
}).refine((s) => allowedFor(s.type)?.includes(s.method), {
  message: `Only ${
    Object.entries(ALLOWED).map(([type, methods]) =>
      `${type} ${methods.join(" and ")}`
    ).join(", ")
  } can be saved in bulk.`,
});
const AtOnce = z.number().int().min(1).max(8).default(4);
const Save = z.object({
  // Swamp allows 100 nested runs.
  steps: z.array(Step).min(1).max(90),
  atOnce: AtOnce.describe(
    "How many to save side by side. Steps for one name keep their order, but records go before people, and people before what names them",
  ),
});
const Upgrade = z.object({
  most: z.number().int().min(1).max(90).default(90).describe(
    "How many to do in this run",
  ),
  atOnce: AtOnce,
});

type Run = {
  type: string;
  name: string;
  method: string;
  arguments: JsonRecord;
};
/** Runs them, one name's in order. After one fails, its name is left alone. */
async function runAll(context: Context, turns: Run[][], atOnce: number) {
  const failed = new Map<string, { name: string; error: string }>();
  let saved = 0;
  const key = (run: Run) => `${run.type} ${run.name}`;
  for (const turn of turns) {
    const waiting = [...Map.groupBy(turn, key).values()];
    const work = async () => {
      while (waiting.length > 0) {
        const next = waiting.shift()!;
        for (const run of next) {
          if (failed.has(key(run))) break;
          context.signal.throwIfAborted();
          const done = await context.runModel({
            modelType: `@josh/genealogy/${run.type}`,
            name: run.name,
            method: run.method,
            arguments: run.arguments,
          });
          if (done.ok) saved++;
          else {
            failed.set(key(run), {
              name: run.name,
              error: `${run.method}: ${done.error.message}`,
            });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: atOnce }, work));
  }
  return { saved, failed: [...failed.values()] };
}

/** Behavior definition for saving or upgrading many genealogy drafts in one run. */
export const behavior = {
  type: "@josh/genealogy/bulk",
  version: "2026.12.24.4",
  description:
    "Save many drafts in one run, to bring in research done elsewhere.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.4",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    result: {
      description: "What the last run saved, and what it could not",
      schema: z.object({
        saved: z.number(),
        failed: z.array(z.object({ name: z.string(), error: z.string() })),
        left: z.number().optional().describe("Still to upgrade"),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    save: {
      kind: "update",
      description:
        "Save drafts of people, claims, records and stories, and leads on a question. One that fails doesn't stop the rest",
      arguments: Save,
      execute: async (args: z.infer<typeof Save>, context: Context) => {
        const { steps, atOnce } = Save.parse(args);
        const turns: [Run[], Run[], Run[]] = [[], [], []];
        for (const step of steps) turns[phaseOf(step)].push(step);
        const { saved, failed } = await runAll(context, turns, atOnce);
        return {
          dataHandles: [
            await context.writeResource("result", "result", { saved, failed }),
          ],
        };
      },
    },
    upgrade: {
      kind: "update",
      description:
        "Save old dates, places and event types in today's shape, some at a time. Run it again until none are left. No claim, reading or sign-off changes",
      arguments: Upgrade,
      execute: async (args: z.infer<typeof Upgrade>, context: Context) => {
        const { most, atOnce } = Upgrade.parse(args);
        const old = async (
          type: string,
          spec: string,
          better: (stored: JsonRecord) => JsonRecord | null,
        ) =>
          (await context.queryData(
            `modelType == "@josh/genealogy/${type}" && specName == "${spec}" && dataType == "resource"`,
          )).filter((d) => better(d.attributes) !== null)
            .map((d): Run => ({
              type,
              name: d.modelName,
              method: "upgrade",
              arguments: {},
            }));
        const [people, records] = await Promise.all([
          old("person", "profile", upgradeProfile),
          old("record", "citation", upgradeCitation),
        ]);
        const waiting = [...people, ...records];
        const { saved, failed } = await runAll(
          context,
          [waiting.slice(0, most)],
          atOnce,
        );
        const left = waiting.length - saved;
        return {
          dataHandles: [
            await context.writeResource("result", "result", {
              saved,
              failed,
              left,
            }),
          ],
        };
      },
    },
  },
};
