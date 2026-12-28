import { z } from "npm:zod@4";
import { DateInput, GenealogyDate, sameDate } from "./dates.ts";
import { Place, PlaceInput, samePlace } from "./places.ts";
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

/** Legacy event labels mapped onto canonical `EventType`s; the original words stay as `label`. */
export const EVENT_TYPE_ALIASES: Readonly<Record<string, EventType>> = {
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

export const SINGLE_OCCURRENCE_EVENTS: readonly EventType[] = [
  "birth",
  "baptism",
  "death",
  "burial",
];

export type ParsedEventType = { type: EventType; label?: string };

/** Parses an event type string or known alias. Null when it matches neither. */
export function parseEventType(
  words: string,
  label?: string,
): ParsedEventType | null {
  const plain = words.trim().toLowerCase();
  const exact = EventType.safeParse(plain);
  if (exact.success) return { type: exact.data, label };
  if (!Object.hasOwn(EVENT_TYPE_ALIASES, plain)) return null;
  return { type: EVENT_TYPE_ALIASES[plain], label: label ?? words.trim() };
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

const Role = z.string().min(1).describe(
  "witness, informant, bride, visitor, ...",
);

const PersonParticipant = z.strictObject({
  person: PersonId.describe("Their ID, once they are on file"),
  role: Role,
});

const NameRefParticipant = z.strictObject({
  nameRef: NameRef.describe(
    "Or a name in a record, when nobody has said who it is",
  ),
  role: Role,
});

/** GEDCOM's ASSO: somebody else who was there. Either a filed person or a record nameRef. */
export const Participant = z.union([PersonParticipant, NameRefParticipant]);
export type Participant = z.infer<typeof Participant>;

/** Input parser for participants that preserves specific field error messages. */
export const ParticipantInput = z.object({
  person: PersonId.optional().describe("Their ID, once they are on file"),
  nameRef: NameRef.optional().describe(
    "Or a name in a record, when nobody has said who it is",
  ),
  role: Role,
}).transform((p, ctx): Participant => {
  if (p.person) return { person: p.person, role: p.role };
  if (p.nameRef) return { nameRef: p.nameRef, role: p.role };
  ctx.addIssue({ code: "custom", message: "Give a person or a nameRef." });
  return z.NEVER;
});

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

/** An event as a person or an agent gives it. Parsed directly into `Event`. */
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
  participants: z.array(ParticipantInput).default([]).describe(
    "Who else was there. Never proof of how they are related",
  ),
}).transform(({ type, record, records, ...given }, ctx): Event => {
  const typed = parseEventType(type, given.label);
  if (!typed) {
    ctx.addIssue({
      code: "custom",
      path: ["type"],
      message: `There is no event type "${type}". Use one of ${
        EventType.options.join(", ")
      }. For anything else give "type":"other" and a short "label".`,
    });
    return z.NEVER;
  }
  if (
    SINGLE_OCCURRENCE_EVENTS.includes(typed.type) &&
    given.date?.kind === "from_to"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["date"],
      message:
        `A ${typed.type} doesn't last from one date to another. Say "between 1840 and 1845", or give the words as {"raw":"...","kind":"phrase"}.`,
    });
    return z.NEVER;
  }
  const mergedRecords = [
    ...new Set([
      ...(records ?? []).filter((r) => r.length > 0),
      ...(record ? [record] : []),
    ]),
  ];
  return filled({
    type: typed.type,
    label: typed.label,
    date: given.date,
    place: given.place,
    note: given.note || undefined,
    records: mergedRecords,
    participants: given.participants,
  });
});

export function sameParticipant(a: Participant, b: Participant): boolean {
  if (a.role !== b.role) return false;
  if ("person" in a && "person" in b) return a.person === b.person;
  if ("nameRef" in a && "nameRef" in b) return a.nameRef === b.nameRef;
  return false;
}

function participantKey(p: Participant): string {
  return "person" in p ? `p:${p.person}:${p.role}` : `n:${p.nameRef}:${p.role}`;
}

function hasAllStrings(more: string[], less: string[]): boolean {
  const known = new Set(more);
  return less.every((v) => known.has(v));
}

function hasAllParticipants(more: Participant[], less: Participant[]): boolean {
  const known = new Set(more.map(participantKey));
  return less.every((p) => known.has(participantKey(p)));
}

function unionParticipants(a: Participant[], b: Participant[]): Participant[] {
  const seen = new Map<string, Participant>();
  for (const p of [...a, ...b]) {
    const key = participantKey(p);
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}

const agrees = (more: Event, less: Event) =>
  more.type === less.type &&
  (!less.label || more.label?.toLowerCase() === less.label.toLowerCase()) &&
  (!less.date || sameDate(more.date, less.date)) &&
  (!less.place || samePlace(more.place, less.place)) &&
  (!less.note || more.note === less.note);

/** Whether `more` says everything `less` does. */
const covers = (more: Event, less: Event) =>
  agrees(more, less) &&
  hasAllStrings(more.records, less.records) &&
  hasAllParticipants(more.participants, less.participants);

/** The same fact from another record. A bare type could be any other day. */
const sameFact = (a: Event, b: Event) =>
  agrees(a, b) && agrees(b, a) && Boolean(a.date || a.place || a.note);

/** Adds one to a list, unless it is there already, perhaps with more to it. */
export function addEvent(events: Event[], event: Event): Event[] {
  if (events.some((e) => covers(e, event))) return events;
  const vaguer = events.findIndex((e) => covers(event, e));
  if (vaguer >= 0) return events.with(vaguer, event);
  const same = events.findIndex((e) => sameFact(e, event));
  if (same < 0) return [...events, event];
  return events.with(same, {
    ...events[same],
    records: [...new Set([...events[same].records, ...event.records])],
    participants: unionParticipants(
      events[same].participants,
      event.participants,
    ),
  });
}

/** Earliest first. What has no date goes last, in the order it was saved. */
export function inOrder(events: Event[]): Event[] {
  return events.toSorted((a, b) => {
    const aSort = a.date?.sort;
    const bSort = b.date?.sort;
    if (!aSort && !bSort) return 0;
    if (!aSort) return 1;
    if (!bSort) return -1;
    return aSort.localeCompare(bSort);
  });
}

/** "Draft registration" rather than "military", when somebody said which. */
export const titleOf = ({ type, label }: Pick<Event, "type" | "label">) =>
  label ?? type;
