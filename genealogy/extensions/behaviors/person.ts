import { z } from "npm:zod@4";
import {
  type Context,
  KEEP_EVERYTHING,
  now,
  sha256,
  slug,
} from "./_lib/runtime.ts";

const Event = z.object({
  type: z.string().describe("birth, marriage, residence, death, burial, ..."),
  date: z.string().optional(),
  place: z.string().optional(),
  note: z.string().optional(),
  record: z.string().optional().describe("Name of the record it rests on"),
});
type Event = z.infer<typeof Event>;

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
type Profile = z.infer<typeof Profile>;

/** No defaults, so what is left out can be told from what is empty. */
const Draft = z.object({
  name: Profile.shape.name,
  variants: Profile.shape.variants.unwrap().optional(),
  sex: Profile.shape.sex.unwrap().optional(),
  living: Profile.shape.living.unwrap().optional(),
  visibility: Profile.shape.visibility.unwrap().optional(),
  events: Profile.shape.events.unwrap().optional(),
  story: Profile.shape.story.unwrap().optional(),
  replace: z.boolean().default(false).describe(
    "Throw away everything saved and keep only this. For correcting a mistake",
  ),
});

/** Whether `more` says everything `less` does. */
const covers = (more: Event, less: Event) =>
  Object.entries(less).every(([key, value]) =>
    value === undefined || more[key as keyof Event] === value
  );

/** Add to what is saved, so two agents can work on the same person. */
export function addTo(
  saved: Profile | null,
  { replace, ...draft }: z.input<typeof Draft>,
): Profile {
  if (!saved || replace) return Profile.parse(draft);
  const { variants = [], events = [], ...given } = draft;
  const names = [...saved.variants, saved.name, ...variants];
  const kept = [...saved.events];
  for (const event of events) {
    if (kept.some((e) => covers(e, event))) continue;
    const vaguer = kept.findIndex((e) => covers(event, e));
    if (vaguer < 0) kept.push(event);
    else kept[vaguer] = event;
  }
  return Profile.parse({
    ...saved,
    ...given,
    variants: [...new Set(names)].filter((n) => n !== draft.name),
    events: kept,
  });
}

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

const Correction = z.object({
  site: z.string().min(1).describe("Such as Find a Grave"),
  url: z.string().url().describe("The page to correct"),
  about: z.string().min(1).describe("What is wrong, such as first name"),
  says: z.string().min(1).describe("What the site has now"),
  shouldSay: z.string().min(1),
  because: z.string().min(1).describe(
    "How we know: the record, or the relative who said so",
  ),
  by: z.string(),
  at: z.string(),
  status: z.enum(["open", "reported", "fixed", "declined"]).describe(
    "reported: the owner has told the site. declined: the site or the owner said no",
  ),
  statusAt: z.string(),
});
type Correction = z.infer<typeof Correction>;
const NoteCorrection = Correction.omit({
  at: true,
  status: true,
  statusAt: true,
});
const MarkCorrection = z.object({
  correction: z.string().describe("Its data name"),
  status: Correction.shape.status,
});
/** The same mistake noted twice is one correction. */
async function correctionName(
  { url, about }: Pick<Correction, "url" | "about">,
) {
  const what = slug(about);
  const key = await sha256(new TextEncoder().encode(`${url} ${what}`));
  return `correction-${what.slice(0, 40)}-${key.slice(0, 8)}`;
}

export const behavior = {
  type: "@josh/genealogy/person",
  version: "2026.12.24.3",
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
        "Add details. What is saved already stays, and a name or story given again takes over",
      arguments: Draft,
      execute: async (args: z.infer<typeof Draft>, context: Context) => {
        const stored = await context.readResource("profile");
        const saved = stored ? Profile.parse(stored) : null;
        return {
          dataHandles: [
            await context.writeResource(
              "profile",
              "profile",
              addTo(saved, args),
            ),
          ],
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
