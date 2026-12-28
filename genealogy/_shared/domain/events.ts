import { z } from "npm:zod@4";
import {
  JsonObject,
  type JsonRecord,
  type JsonValue,
  JsonValueSchema,
} from "../runtime.ts";
import { DateInput, GenealogyDate, readDate, sameDate } from "./dates.ts";
import { Place, PlaceInput, readPlace, samePlace } from "./places.ts";
import { filled } from "./raw.ts";

export const EventType = z.enum([
  "birth",
  "baptism",
  "death",
  "burial",
  "marriage",
  "divorce",
  "residence",
  "census",
  "occupation",
  "education",
  "graduation",
  "migration",
  "land",
  "probate",
  "military",
  "other", // GEDCOM's EVEN, whose TYPE is our label
]);
export type EventType = z.infer<typeof EventType>;

type EventAliases = Record<string, EventType>;

/** What these were called before there was a list. The words stay, as a label. */
const ALSO: EventAliases = {
  christening: "baptism",
  wedding: "marriage",
  work: "occupation",
  "census taker": "occupation",
  move: "migration",
  property: "land",
  will: "probate",
  estate: "probate",
  "estate account": "probate",
  "estate administrator": "probate",
  "estate sale": "probate",
  "military service": "military",
  "military registration": "military",
  "draft registration": "military",
  pension: "military",
  captured: "military",
  released: "military",
  // A child's place is in a claim. Here it is only something to know them by.
  child: "other",
  "death of a son": "other",
  church: "other",
  "civic role": "other",
  court: "other",
  engagement: "other",
  event: "other",
  fact: "other",
  "family visit": "other",
  newspaper: "other",
  remembered: "other",
  speech: "other",
};

const ONCE: EventType[] = ["birth", "baptism", "death", "burial"];

type Typed = { type: EventType; label?: string };
/** Null when it is on neither list. */
function typeOf(words: string, label?: string): Typed | null {
  const plain = words.trim().toLowerCase();
  const exact = EventType.safeParse(plain);
  if (exact.success) return { type: exact.data, label };
  if (!Object.hasOwn(ALSO, plain)) return null;
  return { type: ALSO[plain], label: label ?? words.trim() };
}

/** A name in a record: will-1820#m1. */
export const NameRef = z.string().regex(
  /^[^\s#]+#m\d+$/,
  "Give a name in a record, like will-1820#m1.",
);
export const PersonId = z.string().regex(
  /^[^\s#]+$/,
  "Give person IDs, not names.",
);

/** GEDCOM's ASSO: somebody else who was there. It proves no relationship. */
const Participant = z.object({
  person: PersonId.optional().describe("Their ID, once they are on file"),
  nameRef: NameRef.optional().describe(
    "Or a name in a record, when nobody has said who it is",
  ),
  role: z.string().min(1).describe("witness, informant, bride, visitor, ..."),
}).refine((p) => p.person || p.nameRef, "Give a person or a nameRef.");
export type Participant = z.infer<typeof Participant>;

export const Event = z.object({
  type: EventType,
  label: z.string().optional().describe("What sort, such as draft card"),
  date: GenealogyDate.optional(),
  place: Place.optional(),
  note: z.string().optional(),
  records: z.array(z.string()).describe("Names of the records it rests on"),
  participants: z.array(Participant),
});
export type Event = z.infer<typeof Event>;

const NonEmptyString = z.string().min(1);
const texts = (value: JsonValue | undefined): string[] =>
  Array.isArray(value)
    ? value.flatMap((v) => {
      const parsed = NonEmptyString.safeParse(v);
      return parsed.success ? [parsed.data] : [];
    })
    : [];
const text = (value: JsonValue | undefined): string | undefined => {
  const parsed = NonEmptyString.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

/** An event as it was saved, in the old shape or the new. Never fails. */
export function readEvent(stored: JsonValue | undefined): Event {
  const parsed = JsonObject.safeParse(stored);
  const e: JsonRecord = parsed.success ? parsed.data : {};
  const words = text(e.type) ?? "event";
  const singleRecord = text(e.record);
  return filled({
    ...typeOf(words, text(e.label)) ??
      { type: "other" as const, label: text(e.label) ?? words },
    date: readDate(e.date),
    place: readPlace(e.place),
    note: text(e.note),
    records: [
      ...new Set([
        ...texts(e.records),
        ...(singleRecord ? [singleRecord] : []),
      ]),
    ],
    participants: (Array.isArray(e.participants) ? e.participants : [])
      .flatMap((p) => {
        const parsedParticipant = Participant.safeParse(p);
        return parsedParticipant.success ? [parsedParticipant.data] : [];
      }),
  });
}
/** Everything that happened to someone, from their saved profile. */
export const eventsOf = (
  profile: JsonRecord | null | undefined,
): Event[] =>
  Array.isArray(profile?.events) ? profile.events.map(readEvent) : [];
export const StoredEvent = JsonValueSchema.optional().transform(readEvent);

/** An event as a person or an agent gives it. */
export const EventInput = z.object({
  type: z.string().describe(EventType.options.join(", ")),
  label: z.string().min(1).max(60).optional().describe(
    "What sort, in a few words. Say it for other",
  ),
  date: DateInput.optional().describe("As the record has it: by 2 May 1952"),
  place: PlaceInput.optional().describe("Smallest part first"),
  note: z.string().optional(),
  record: z.string().optional().describe("Name of the record it rests on"),
  records: z.array(z.string()).optional().describe("Or several of them"),
  participants: z.array(Participant).default([]).describe(
    "Who else was there. Never proof of how they are related",
  ),
}).transform(({ type, ...given }, ctx): Event => {
  const typed = typeOf(type, given.label);
  if (typed && ONCE.includes(typed.type) && given.date?.kind === "from_to") {
    ctx.addIssue({
      code: "custom",
      path: ["date"],
      message:
        `A ${typed.type} doesn't last from one date to another. Say "between 1840 and 1845", or give the words as {"raw":"...","kind":"phrase"}.`,
    });
    return z.NEVER;
  }
  if (typed) return readEvent({ ...given, ...typed });
  ctx.addIssue({
    code: "custom",
    path: ["type"],
    message: `There is no event type "${type}". Use one of ${
      EventType.options.join(", ")
    }. For anything else give "type":"other" and a short "label".`,
  });
  return z.NEVER;
});

const has = <T>(more: T[], less: T[]) => {
  const known = new Set(more.map((v) => JSON.stringify(v)));
  return less.every((v) => known.has(JSON.stringify(v)));
};
const agrees = (more: Event, less: Event) =>
  more.type === less.type &&
  (!less.label || more.label?.toLowerCase() === less.label.toLowerCase()) &&
  (!less.date || sameDate(more.date, less.date)) &&
  (!less.place || samePlace(more.place, less.place)) &&
  (!less.note || more.note === less.note);
/** Whether `more` says everything `less` does. */
const covers = (more: Event, less: Event) =>
  agrees(more, less) && has(more.records, less.records) &&
  has(more.participants, less.participants);
/** The same fact from another record. A bare type could be any other day. */
const sameFact = (a: Event, b: Event) =>
  agrees(a, b) && agrees(b, a) && !!(a.date || a.place || a.note);

const union = <T>(a: T[], b: T[]) => [
  ...new Map([...a, ...b].map((v) => [JSON.stringify(v), v])).values(),
];

/** Adds one to a list, unless it is there already, perhaps with more to it. */
export function addEvent(events: Event[], event: Event): Event[] {
  if (events.some((e) => covers(e, event))) return events;
  const vaguer = events.findIndex((e) => covers(event, e));
  if (vaguer >= 0) return events.with(vaguer, event);
  const same = events.findIndex((e) => sameFact(e, event));
  if (same < 0) return [...events, event];
  return events.with(same, {
    ...events[same],
    records: union(events[same].records, event.records),
    participants: union(events[same].participants, event.participants),
  });
}

/** Earliest first. What has no date goes last, in the order it was saved. */
export const inOrder = (events: Event[]): Event[] =>
  events.toSorted((a, b) =>
    (a.date?.sort ?? "9999").localeCompare(b.date?.sort ?? "9999")
  );

/** "Draft registration" rather than "military", when somebody said which. */
export const titleOf = ({ type, label }: Pick<Event, "type" | "label">) =>
  label ?? type;
