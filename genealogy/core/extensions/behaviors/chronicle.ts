import { z } from "npm:zod@4";
import { DateInput, StoredDate } from "../../../_shared/domain/dates.ts";
import { PersonId } from "../../../_shared/domain/events.ts";
import { PlaceInput, StoredPlace } from "../../../_shared/domain/places.ts";
import { filled } from "../../../_shared/domain/raw.ts";
import { isDeceased } from "../../../_shared/domain/person_status.ts";
import { checkNamed } from "../../../_shared/on_file.ts";
import { mention } from "../../../_shared/packet.ts";
import {
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  slug,
} from "../../../_shared/runtime.ts";

const Story = z.object({
  title: z.string().min(1),
  kind: z.enum([
    "biography",
    "anecdote",
    "military",
    "oral_history",
    "poem",
    "profile",
  ]),
  date: StoredDate.optional().describe(
    "When it happened, not when it was told",
  ),
  place: StoredPlace.optional(),
  people: z.array(PersonId).default([]).describe(
    "IDs of everyone in it. It shows on their pages, and proves nothing",
  ),
  records: z.array(z.string()).default([]).describe("Records it draws on"),
  visibility: z.enum(["private", "shareable"]).default("private"),
  body: z.string().min(1),
  by: z.string().describe("Who wrote or told it"),
  at: z.string(),
});
type Story = z.infer<typeof Story>;

/** No defaults, so what is left out can be told from what is empty. */
const Write = z.object({
  story: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional().describe(
    "Its short name, such as the-flood. Made from the title when left out",
  ),
  title: z.string().min(1).optional(),
  kind: z.enum([
    "biography",
    "anecdote",
    "military",
    "oral_history",
    "poem",
    "profile",
  ]).optional(),
  date: DateInput.optional(),
  place: PlaceInput.optional(),
  people: z.array(PersonId).optional().describe(
    "IDs of everyone in it. It shows on their pages, and proves nothing",
  ),
  records: z.array(z.string()).optional().describe("Records it draws on"),
  visibility: z.enum(["private", "shareable"]).optional(),
  body: z.string().min(1).optional(),
  by: z.string().describe("Who wrote or told it"),
  replace: z.boolean().default(false).describe(
    "Write it anew, and keep only this. Earlier versions stay in Swamp",
  ),
});

/** Add to what is saved, as a person's draft does. */
export function tell(
  saved: Story | null,
  given: z.input<typeof Write>,
  at: string,
): Story {
  const { replace, story: _, ...draft } = Write.parse(given);
  if (!saved || replace) {
    const missing = (["title", "kind", "body"] as const)
      .filter((key) => !draft[key]);
    if (missing.length > 0) {
      throw new Error(`A new story needs a ${missing.join(" and a ")}.`);
    }
    return Story.parse({ ...draft, at });
  }
  if (draft.body && draft.body.trim() !== saved.body.trim()) {
    throw new Error(
      `Nothing was saved. "${saved.title}" is told differently already. Give this one another name as story, or everything worth keeping with replace.`,
    );
  }
  const both = (key: "people" | "records") => [
    ...new Set([...saved[key], ...draft[key] ?? []]),
  ];
  return Story.parse({
    ...saved,
    ...filled(draft),
    body: saved.body,
    people: both("people"),
    records: both("records"),
    at,
  });
}

/** Refuses to share what tells of the living, by ID or by name in the words. */
async function refuseToShareTheLiving(context: Context, story: Story) {
  if (story.visibility !== "shareable") return;
  const profiles = await context.queryData(
    `modelType == "@josh/genealogy/person" && specName == "profile" && dataType == "resource"`,
  );
  const words = `${story.title}. ${story.body}`;
  const living = profiles.filter(({ modelName, attributes: p }) =>
    !isDeceased(p) &&
    (story.people.includes(modelName) ||
      mention(words, [
        String(p.name ?? ""),
        ...(p.variants ?? []) as string[],
      ]))
  );
  if (living.length > 0) {
    throw new Error(
      `Nothing was saved. It tells of ${
        living.map((p) => p.modelName).join(", ")
      }, who may be living, so it stays private.`,
    );
  }
}

/** Behavior definition for family stories kept beside evidence. */
export const behavior = {
  type: "@josh/genealogy/chronicle",
  version: "2026.12.24.1",
  description:
    'Written stories about the family, each with who is in it and what it draws on. Make one, called "chronicle".',
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.1",
      description: "Initial version upgrade entry",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    story: {
      description: "One story. Not evidence: no claim looks at it",
      schema: Story,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    write: {
      kind: "update",
      description:
        "Save a story, or add people and records to one. A different text for a saved story is refused",
      arguments: Write,
      execute: async (args: z.infer<typeof Write>, context: Context) => {
        const name = args.story ?? slug(args.title ?? "");
        if (!name) throw new Error("Give the story a title, or its name.");
        const stored = await context.readResource(`story-${name}`);
        const story = tell(stored ? Story.parse(stored) : null, args, now());
        await checkNamed(context, args);
        await refuseToShareTheLiving(context, story);
        return {
          dataHandles: [
            await context.writeResource("story", `story-${name}`, story),
          ],
        };
      },
    },
  },
};
