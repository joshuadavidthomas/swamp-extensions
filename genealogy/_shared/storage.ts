/**
 * Swamp Storage Boundary Decoders.
 *
 * Parses stored Swamp resources (`profile`, `treeCheck`, `name`, `date`, `place`,
 * `event`) once at the read boundary into strict domain types so behaviors and
 * domain rules never poke raw `JsonRecord` attributes.
 */
import { z } from "npm:zod@4";
import { GenealogyDate, parseDate, phraseDate } from "./domain/dates.ts";
import { Event, parseEventType, Participant } from "./domain/events.ts";
import { type PersonStatus, personStatus } from "./domain/person_status.ts";
import { parsePlace, Place } from "./domain/places.ts";
import { filled } from "./domain/raw.ts";
import {
  all,
  JsonObject,
  type JsonRecord,
  type JsonValue,
  JsonValueSchema,
  one,
  type StoredRecord,
} from "./runtime.ts";

const NonEmptyString = z.string().min(1);

function nonEmptyString(value: JsonValue | undefined): string | undefined {
  const parsed = NonEmptyString.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function nonEmptyStrings(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = nonEmptyString(item);
    if (text) out.push(text);
  }
  return out;
}

/**
 * Decodes a date from a stored Swamp resource or external archive scrape.
 * Accepts canonical `GenealogyDate` or a free-text string (falling back to a
 * `phrase` date when unparseable). Returns `undefined` when blank/absent.
 */
export function decodeStoredDate(
  stored: JsonValue | undefined,
): GenealogyDate | undefined {
  const canonical = GenealogyDate.safeParse(stored);
  if (canonical.success) return canonical.data;
  const text = nonEmptyString(stored)?.trim();
  return text ? parseDate(text) ?? phraseDate(text) : undefined;
}

/** Zod schema for Swamp resources and external site payloads holding dates. */
export const StoredDate = JsonValueSchema.optional().transform(
  decodeStoredDate,
);

/**
 * Decodes a place from a stored Swamp resource or external archive scrape.
 * Accepts canonical `Place` or a free-text string (falling back to
 * `{ raw, parts: [] }` when unparseable). Returns `undefined` when blank/absent.
 */
export function decodeStoredPlace(
  stored: JsonValue | undefined,
): Place | undefined {
  const canonical = Place.safeParse(stored);
  if (canonical.success) return filled(canonical.data);
  const text = nonEmptyString(stored)?.trim();
  return text ? parsePlace(text) ?? { raw: text, parts: [] } : undefined;
}

/** Zod schema for Swamp resources and external site payloads holding places. */
export const StoredPlace = JsonValueSchema.optional().transform(
  decodeStoredPlace,
);

/** Decodes a stored Swamp event into a canonical `Event`. */
export function decodeStoredEvent(stored: JsonValue | undefined): Event {
  const canonical = Event.safeParse(stored);
  if (canonical.success) return filled(canonical.data);
  const parsed = JsonObject.safeParse(stored);
  const raw: JsonRecord = parsed.success ? parsed.data : {};
  const words = nonEmptyString(raw.type) ?? "event";
  const label = nonEmptyString(raw.label);
  const typed = parseEventType(words, label) ??
    { type: "other" as const, label: label ?? words };
  const participants: z.infer<typeof Participant>[] = [];
  if (Array.isArray(raw.participants)) {
    for (const item of raw.participants) {
      const parsedParticipant = Participant.safeParse(item);
      if (parsedParticipant.success) participants.push(parsedParticipant.data);
    }
  }
  return filled({
    type: typed.type,
    label: typed.label,
    date: decodeStoredDate(raw.date),
    place: decodeStoredPlace(raw.place),
    note: nonEmptyString(raw.note),
    records: [...new Set(nonEmptyStrings(raw.records))],
    participants,
  });
}

/** Zod schema for Swamp resources holding events. */
export const StoredEvent = JsonValueSchema.optional().transform(
  decodeStoredEvent,
);

/** Decodes every event stored on a raw person profile. */
export function decodeStoredEvents(
  profile: JsonRecord | null | undefined,
): Event[] {
  return Array.isArray(profile?.events)
    ? profile.events.map(decodeStoredEvent)
    : [];
}

/** Decoded person profile at the Swamp read boundary. */
export type PersonProfile = {
  name: string;
  variants: string[];
  sex?: string;
  status: PersonStatus | null;
  events: Event[];
  story?: string;
};

/** Decoded public-tree check recorded on a person behavior. */
export type TreeCheck = {
  site: string;
  looked: string;
  result: string;
  by?: string;
  at: string;
};

/** Everything stored on a `@josh/genealogy/person` behavior, decoded once. */
export type DecodedPerson = {
  profile: PersonProfile | null;
  treeChecks: TreeCheck[];
};

const StoredTreeCheck = z.object({
  site: z.string().default(""),
  looked: z.string().default(""),
  result: z.string().default(""),
  by: z.string().optional(),
  at: z.string().default(""),
});

/** Decodes a raw Swamp `profile` resource into a typed `PersonProfile`. */
export function decodeStoredProfile(
  stored: JsonRecord | null | undefined,
): PersonProfile | null {
  if (!stored) return null;
  return filled({
    name: nonEmptyString(stored.name) ?? "",
    variants: nonEmptyStrings(stored.variants),
    sex: nonEmptyString(stored.sex),
    status: personStatus(stored),
    events: decodeStoredEvents(stored),
    story: nonEmptyString(stored.story),
  });
}

/** Decodes all resources of a `@josh/genealogy/person` behavior. */
export function decodeStoredPerson(
  data: StoredRecord[] | undefined,
): DecodedPerson {
  const profile = decodeStoredProfile(one(data, "profile"));
  const treeChecks: TreeCheck[] = [];
  for (const raw of all(data, "treeCheck")) {
    const parsed = StoredTreeCheck.safeParse(raw);
    if (parsed.success) treeChecks.push(filled(parsed.data));
  }
  return { profile, treeChecks };
}

/** A name mention extracted from a `@josh/genealogy/record` behavior. */
export type NameMention = {
  id: string;
  name: string;
  role: string;
  details: string;
  living: boolean;
  heldBy?: string;
  note?: string;
};

/** Decodes a raw Swamp `name` resource into a typed `NameMention`. */
export function decodeStoredName(raw: JsonRecord): NameMention {
  return filled({
    id: nonEmptyString(raw.id) ?? "",
    name: nonEmptyString(raw.name) ?? "",
    role: nonEmptyString(raw.role) ?? "",
    details: nonEmptyString(raw.details) ?? "",
    living: raw.living === true,
    heldBy: nonEmptyString(raw.heldBy),
    note: nonEmptyString(raw.note),
  });
}

/** Decodes all `name` mentions on a record behavior, sorted by ID. */
export function decodeStoredNames(
  data: StoredRecord[] | undefined,
): NameMention[] {
  return all(data, "name")
    .map(decodeStoredName)
    .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}
