import { z } from "npm:zod@4";
import { type Context, KEEP_EVERYTHING, now } from "./_lib/runtime.ts";
import { basisOf, Decision, problemsWith } from "./_lib/claim_rules.ts";
import {
  contradictions,
  type File,
  loadFile,
  withDecisions,
} from "./_lib/file.ts";

const Approve = z.object({
  claims: z.array(z.string()).min(1).describe(
    "Claims to approve together. If one can't be, none are",
  ),
  by: z.string(),
  note: z.string().default(""),
});
const SendBack = z.object({
  claim: z.string(),
  by: z.string(),
  reason: z.string().min(1),
});

/** Judge a batch by how the whole file would stand with all of it approved. */
export function decide(
  file: File,
  { claims, by, note }: z.infer<typeof Approve>,
  at: string,
): { decisions: Decision[]; problems: string[] } {
  const decisions: Decision[] = [];
  const problems: string[] = [];
  for (const name of new Set(claims)) {
    const claim = file.claims.find((c) => c.name === name);
    if (!claim) {
      problems.push(`${name}: no such claim.`);
      continue;
    }
    const waiting = claim.status === "ready" ||
      claim.status === "changed" &&
        problemsWith(claim, file.records, file.ruledOut).length === 0;
    if (!waiting) {
      problems.push(
        [`${name}: it is ${claim.status.replace("_", " ")}.`, ...claim.why]
          .join(" "),
      );
      continue;
    }
    decisions.push({
      claim: name,
      decision: "approved",
      by,
      reason: note,
      basis: basisOf(claim, file.records),
      at,
    });
  }
  const after = withDecisions(file, decisions);
  for (const { claim: name } of decisions) {
    const claim = after.claims.find((c) => c.name === name)!;
    if (claim.status !== "signed_off") {
      problems.push(`${name}: ${claim.why.join(" ")}`);
    }
  }
  const already = new Set(contradictions(file));
  problems.push(...contradictions(after).filter((c) => !already.has(c)));
  return { decisions, problems };
}

export const behavior = {
  type: "@josh/genealogy/sign-off",
  version: "2026.12.23.4",
  description:
    "The family's decisions on claims. For the person who owns the tree, never for agents.",
  globalArguments: z.object({}),
  resources: {
    decision: {
      description: "What was decided, and exactly what it was based on",
      schema: Decision,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    approve: {
      kind: "update",
      description: "Let claims count in the tree. Owner only, never an agent",
      arguments: Approve,
      execute: async (args: z.infer<typeof Approve>, context: Context) => {
        const { decisions, problems } = decide(
          await loadFile(context),
          args,
          now(),
        );
        if (problems.length > 0) {
          throw new Error(
            `Nothing was approved.\n${
              problems.map((p) => `- ${p}`).join("\n")
            }`,
          );
        }
        return {
          dataHandles: await Promise.all(
            decisions.map((d) =>
              context.writeResource("decision", `decision-${d.claim}`, d)
            ),
          ),
        };
      },
    },
    send_back: {
      kind: "update",
      description: "Return a claim with the reason. Owner only, never an agent",
      arguments: SendBack,
      execute: async (args: z.infer<typeof SendBack>, context: Context) => {
        const file = await loadFile(context);
        const claim = file.claims.find((c) => c.name === args.claim);
        if (!claim) throw new Error(`No claim called ${args.claim}.`);
        return {
          dataHandles: [
            await context.writeResource("decision", `decision-${args.claim}`, {
              claim: args.claim,
              decision: "sent_back",
              by: args.by,
              reason: args.reason,
              basis: basisOf(claim, file.records),
              at: now(),
            }),
          ],
        };
      },
    },
  },
};
