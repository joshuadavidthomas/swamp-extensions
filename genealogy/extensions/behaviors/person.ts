import { z } from "npm:zod@4";
import { type Context, KEEP_EVERYTHING, now, slug } from "./_lib/runtime.ts";

const Event = z.object({
  type: z.string().describe("birth, marriage, residence, death, burial, ..."),
  date: z.string().optional(),
  place: z.string().optional(),
  note: z.string().optional(),
  record: z.string().optional().describe("Name of the record it rests on"),
});

const Profile = z.object({
  name: z.string(),
  variants: z.array(z.string()).default([]).describe("Other spellings"),
  sex: z.enum(["male", "female", "unknown"]).default("unknown"),
  living: z.boolean().default(false),
  visibility: z.enum(["private", "shareable"]).default("private"),
  events: z.array(Event).default([]).describe(
    "Undisputed facts. When records disagree, make a fact claim instead",
  ),
  story: z.string().default(""),
}).refine((p) => !(p.living && p.visibility === "shareable"), {
  message: "A living person stays private.",
});

const TreeCheck = z.object({
  site: z.string(),
  looked: z.string().describe("Profile ID or search used"),
  result: z.string().min(1).describe(
    "What the tree claims and which records it points to, or that nothing was there",
  ),
  by: z.string(),
  at: z.string(),
});
const LogTreeCheck = TreeCheck.omit({ at: true });

export const behavior = {
  type: "@josh/genealogy/person",
  version: "2026.12.23.4",
  description:
    "One person. Anyone may draft one. They join the tree only through a signed-off claim.",
  globalArguments: z.object({}),
  resources: {
    profile: {
      description: "Names, undisputed events and story",
      schema: Profile,
      ...KEEP_EVERYTHING,
    },
    treeCheck: {
      description: "A look at public trees. Clues only",
      schema: TreeCheck,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    draft: {
      kind: "update",
      description: "Add or replace the person's details",
      arguments: Profile,
      execute: async (args: z.infer<typeof Profile>, context: Context) => ({
        dataHandles: [await context.writeResource("profile", "profile", args)],
      }),
    },
    log_tree_check: {
      kind: "update",
      description: "Record what public trees say about this person",
      arguments: LogTreeCheck,
      execute: async (
        args: z.infer<typeof LogTreeCheck>,
        context: Context,
      ) => ({
        dataHandles: [
          await context.writeResource(
            "treeCheck",
            `tree-check-${slug(`${args.site} ${args.looked}`)}`,
            { ...args, at: now() },
          ),
        ],
      }),
    },
  },
};
