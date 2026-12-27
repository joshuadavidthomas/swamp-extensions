import { z } from "npm:zod@4";
import { addEvent, EventInput, StoredEvent } from "./_lib/domain/events.ts";
import { upgradeProfile } from "./_lib/domain/upgrade.ts";
import { checkNamed, livingAmong } from "./_lib/on_file.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  sha256,
  slug,
} from "./_lib/runtime.ts";

const Profile = z.object({
  name: z.string(),
  variants: z.array(z.string()).default([]).describe("Other spellings"),
  sex: z.enum(["male", "female", "unknown"]).default("unknown"),
  living: z.boolean().default(false),
  visibility: z.enum(["private", "shareable"]).default("private"),
  events: z.array(StoredEvent).default([]).describe(
    "Undisputed facts. When records disagree, make a fact claim instead",
  ),
  story: z.string().default(""),
}).refine((p) => !(p.living && p.visibility === "shareable"), {
  message: "A living person stays private.",
});
type Profile = z.infer<typeof Profile>;

/** No defaults, so what is left out can be told from what is empty. */
const Draft = z.object({
  name: z.string(),
  variants: z.array(z.string()).optional().describe("Other spellings"),
  sex: z.enum(["male", "female", "unknown"]).optional(),
  living: z.boolean().optional(),
  visibility: z.enum(["private", "shareable"]).optional(),
  events: z.array(EventInput).optional(),
  story: z.string().optional(),
  replace: z.boolean().default(false).describe(
    "Throw away everything saved and keep only this. For correcting a mistake",
  ),
});

/** Add to what is saved, so two agents can work on the same person. */
export function addTo(
  saved: Profile | null,
  given: z.input<typeof Draft>,
): Profile {
  const { replace, ...draft } = Draft.parse(given);
  if (!saved || replace) return Profile.parse(draft);
  const { variants = [], events = [], story, ...rest } = draft;
  if (story?.trim() && saved.story.trim() && story !== saved.story) {
    throw new Error(
      "Nothing was saved. They have a different story already, which this would have replaced. Leave story out to add the rest. Save another story with chronicle write, or give everything worth keeping with replace.",
    );
  }
  const names = [...saved.variants, saved.name, ...variants];
  return Profile.parse({
    ...saved,
    ...rest,
    story: story?.trim() ? story : saved.story,
    variants: [...new Set(names)].filter((n) => n !== draft.name),
    events: events.reduce(addEvent, saved.events),
  });
}

/** Everyone and everything these events point to. */
const namedIn = (events: Profile["events"]) => {
  const others = events.flatMap((e) => e.participants);
  return {
    people: others.flatMap((p) => p.person ?? []),
    nameRefs: others.flatMap((p) => p.nameRef ?? []),
    records: events.flatMap((e) => e.records),
  };
};

const LogTreeCheck = z.object({
  site: z.string(),
  looked: z.string().describe("Profile ID or search used"),
  result: z.string().min(1).describe(
    "What the tree claims and which records it points to, or that nothing was there",
  ),
  by: z.string(),
});
const TreeCheck = LogTreeCheck.extend({ at: z.string() });

const NoteCorrection = z.object({
  site: z.string().min(1).describe("Such as Find a Grave"),
  url: z.string().url().describe("The page to correct"),
  about: z.string().min(1).describe("What is wrong, such as first name"),
  says: z.string().min(1).describe("What the site has now"),
  shouldSay: z.string().min(1),
  because: z.string().min(1).describe(
    "How we know: the record, or the relative who said so",
  ),
  by: z.string(),
});
const Correction = NoteCorrection.extend({
  at: z.string(),
  status: z.enum(["open", "reported", "fixed", "declined"]).describe(
    "reported: the owner has told the site. declined: the site or the owner said no",
  ),
  statusAt: z.string(),
});
type Correction = z.infer<typeof Correction>;
const MarkCorrection = z.object({
  correction: z.string().describe("Its data name"),
  status: z.enum(["open", "reported", "fixed", "declined"]).describe(
    "reported: the owner has told the site. declined: the site or the owner said no",
  ),
});
/** The same mistake noted twice is one correction. */
async function correctionName(
  { url, about }: Pick<Correction, "url" | "about">,
) {
  const what = slug(about);
  const key = await sha256(new TextEncoder().encode(`${url} ${what}`));
  return `correction-${what.slice(0, 40)}-${key.slice(0, 8)}`;
}

/** Behavior definition for a drafted person profile and public-tree notes. */
export const behavior = {
  type: "@josh/genealogy/person",
  version: "2026.12.24.4",
  description:
    "One person. Anyone may draft one. They join the tree only through a signed-off claim.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.4",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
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
    correction: {
      description: "A mistake about this person on somebody else's website",
      schema: Correction,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    draft: {
      kind: "update",
      description:
        "Add details. What is saved already stays, and a name given again takes over. A second story is refused",
      arguments: Draft,
      execute: async (args: z.infer<typeof Draft>, context: Context) => {
        const stored = await context.readResource("profile");
        const profile = addTo(stored ? Profile.parse(stored) : null, args);
        const own = context.definition.name;
        // Only what is new. An old link that went wrong shouldn't stop work.
        await checkNamed(context, namedIn(args.events ?? []), own);
        if (profile.visibility === "shareable") {
          const living = (await livingAmong(context, namedIn(profile.events)))
            .filter((p) => p !== own);
          if (living.length > 0) {
            throw new Error(
              `Nothing was saved. Their events name ${
                living.join(", ")
              }, who may be living, so they stay private.`,
            );
          }
        }
        return {
          dataHandles: [
            await context.writeResource("profile", "profile", profile),
          ],
        };
      },
    },
    upgrade: {
      kind: "update",
      description:
        "Save old dates, places and event types in today's shape. Changes nothing else, and does nothing the second time",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const stored = await context.readResource("profile");
        const better = stored && upgradeProfile(stored);
        return {
          dataHandles: better
            ? [await context.writeResource("profile", "profile", better)]
            : [],
        };
      },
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
    note_correction: {
      kind: "update",
      description:
        "Note a mistake on a website that the family pointed out, or that a proven claim shows. Otherwise the page may be about somebody else",
      arguments: NoteCorrection,
      execute: async (
        args: z.infer<typeof NoteCorrection>,
        context: Context,
      ) => {
        const name = await correctionName(args);
        const saved = await context.readResource(name);
        const at = now();
        return {
          dataHandles: [
            await context.writeResource("correction", name, {
              status: "open",
              statusAt: at,
              ...saved,
              ...args,
              at,
            }),
          ],
        };
      },
    },
    mark_correction: {
      kind: "update",
      description: "Say a correction was reported, fixed or declined",
      arguments: MarkCorrection,
      execute: async (
        { correction, status }: z.infer<typeof MarkCorrection>,
        context: Context,
      ) => {
        const saved = correction.startsWith("correction-")
          ? await context.readResource(correction)
          : null;
        if (!saved) throw new Error(`There is no ${correction} here.`);
        return {
          dataHandles: [
            await context.writeResource("correction", correction, {
              ...saved,
              status,
              statusAt: now(),
            }),
          ],
        };
      },
    },
  },
};
