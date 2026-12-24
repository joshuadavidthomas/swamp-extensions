import { z } from "npm:zod@4";
import type { Context } from "./_lib/runtime.ts";

/** Drafts only. Evidence, readings and sign-offs need someone to look first. */
const ALLOWED: Record<string, string[]> = {
  person: ["draft"],
  claim: ["propose"],
  record: ["cite", "may_be_about", "attach"],
  question: ["open", "add_candidate", "add_lead", "add_to_get"],
};
const Step = z.object({
  type: z.string().describe("person, claim, record or question"),
  name: z.string(),
  method: z.string(),
  arguments: z.record(z.string(), z.unknown()),
}).refine((s) => ALLOWED[s.type]?.includes(s.method), {
  message: `Only ${
    Object.entries(ALLOWED).map(([type, methods]) =>
      `${type} ${methods.join(" and ")}`
    ).join(", ")
  } can be saved in bulk.`,
});
const Save = z.object({
  // Swamp allows 100 nested runs.
  steps: z.array(Step).min(1).max(90),
  atOnce: z.number().int().min(1).max(8).default(4).describe(
    "How many to save side by side. Steps for one name keep their order",
  ),
});

export const behavior = {
  type: "@josh/genealogy/bulk",
  version: "2026.12.24.3",
  description:
    "Save many drafts in one run, to bring in research done elsewhere.",
  globalArguments: z.object({}),
  resources: {
    result: {
      description: "What the last run saved, and what it could not",
      schema: z.object({
        saved: z.number(),
        failed: z.array(z.object({ name: z.string(), error: z.string() })),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    save: {
      kind: "update",
      description:
        "Save drafts of people, claims and records, and leads on a question. One that fails doesn't stop the rest",
      arguments: Save,
      execute: async (args: z.infer<typeof Save>, context: Context) => {
        const { steps, atOnce } = Save.parse(args);
        const byName = new Map<string, z.infer<typeof Step>[]>();
        for (const step of steps) {
          const key = `${step.type} ${step.name}`;
          byName.set(key, [...byName.get(key) ?? [], step]);
        }
        const waiting = [...byName.values()];
        const failed: { name: string; error: string }[] = [];
        let saved = 0;
        const work = async () => {
          for (let next = waiting.shift(); next; next = waiting.shift()) {
            for (const { type, name, method, arguments: given } of next) {
              context.signal.throwIfAborted();
              const done = await context.runModel({
                modelType: `@josh/genealogy/${type}`,
                name,
                method,
                arguments: given,
              });
              if (!done.ok) {
                failed.push({
                  name,
                  error: `${method}: ${done.error.message}`,
                });
                break;
              }
              saved++;
            }
          }
        };
        await Promise.all(Array.from({ length: atOnce }, work));
        return {
          dataHandles: [
            await context.writeResource("result", "result", { saved, failed }),
          ],
        };
      },
    },
  },
};
