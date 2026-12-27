import { z } from "npm:zod@4";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
} from "../../../_shared/runtime.ts";
import {
  basisOf,
  Decision,
  notAsSeen,
  Seen,
} from "../../../_shared/claim_rules.ts";
import { decide } from "../../../_shared/decide.ts";
import { loadFile } from "../../../_shared/file.ts";

const SeenArg = Seen.optional().describe(
  "What the person was shown of each claim, as `basis` in a decision holds it. A claim that has changed since is refused",
);
const Approve = z.object({
  claims: z.array(z.string()).min(1).describe(
    "Claims to approve together. If one can't be, none are",
  ),
  by: z.string(),
  note: z.string().default(""),
  firsthand: z.boolean().default(false).describe(
    "The owner knows these from their own life, such as who their parents are. They count as proven, drafts too. Refused for people nobody living could have known",
  ),
  seen: SeenArg,
});
const SendBack = z.object({
  claim: z.string(),
  by: z.string(),
  reason: z.string().default(""),
  seen: SeenArg,
});

/** Behavior definition for owner sign-off decisions on genealogical claims. */
export const behavior = {
  type: "@josh/genealogy/sign-off",
  version: "2026.12.24.4",
  description:
    "The family's decisions on claims. For the person who owns the tree, never for agents.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.4",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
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
        const file = await loadFile(context);
        const { decisions, problems } = decide(file, args, now());
        if (args.seen) {
          const claims = file.claims.filter((c) =>
            args.claims.includes(c.name)
          );
          problems.unshift(...notAsSeen(claims, file.records, args.seen));
        }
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
      description:
        "Return a claim, with a reason if there is one. Owner only, never an agent",
      arguments: SendBack,
      execute: async (args: z.infer<typeof SendBack>, context: Context) => {
        const file = await loadFile(context);
        const claim = file.claims.find((c) => c.name === args.claim);
        if (!claim) throw new Error(`No claim called ${args.claim}.`);
        const changed = args.seen
          ? notAsSeen([claim], file.records, args.seen)
          : [];
        if (changed.length > 0) {
          throw new Error(`Nothing was sent back.\n- ${changed.join("\n- ")}`);
        }
        return {
          dataHandles: [
            await context.writeResource("decision", `decision-${args.claim}`, {
              claim: args.claim,
              from: "owner",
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
