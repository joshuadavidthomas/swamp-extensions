import { JsonObject, type JsonRecord, type JsonValue } from "../runtime.ts";
import type { GenealogyDate } from "./dates.ts";
import { personStatus } from "./person_status.ts";
import type { Place } from "./places.ts";
import { filled } from "./raw.ts";
import {
  decodeStoredDate,
  decodeStoredEvents,
  decodeStoredPlace,
} from "../storage.ts";

type Stored = JsonRecord;

function definedKeys(record: JsonRecord): string[] {
  return Object.keys(record).filter((k) => record[k] !== undefined);
}

function objectsEqual(a: JsonRecord, b: JsonRecord): boolean {
  const keysA = definedKeys(a);
  if (keysA.length !== definedKeys(b).length) return false;
  return keysA.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
}

/** Structural equality for JSON values, independent of object key order. */
export function jsonEqual(
  a: JsonValue | undefined,
  b: JsonValue | undefined,
): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length &&
      a.every((item, index) => jsonEqual(item, b[index]));
  }
  const objA = JsonObject.safeParse(a);
  const objB = JsonObject.safeParse(b);
  return objA.success && objB.success && objectsEqual(objA.data, objB.data);
}

/** The new shape, or null when it is saved that way already. */
const changed = (stored: Stored, better: Stored) =>
  jsonEqual(better, stored) ? null : better;

/** Only the date and place change. What a claim rests on isn't in them. */
export const upgradeCitation = (stored: Stored): Stored | null => {
  // Written over in place, so that the keys keep their order.
  const next = { ...stored };
  if ("date" in stored) next.date = decodeStoredDate(stored.date);
  if ("place" in stored) next.place = decodeStoredPlace(stored.place);
  return changed(stored, filled(next));
};
export const upgradeProfile = (stored: Stored): Stored | null => {
  const { living: _living, visibility: _visibility, ...rest } = stored;
  const next: Stored = {
    ...rest,
    status: personStatus(stored) ?? "living",
  };
  if (Array.isArray(stored.events)) next.events = decodeStoredEvents(stored);
  return changed(stored, next);
};

type Count = Record<string, number>;
const add = (counts: Count, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};
const MONTH =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?![a-z])/gi;
/** How something was written, with no name, number or date left in it. */
export const patternOf = (raw: string) =>
  raw.replace(MONTH, "Month").replace(/\d/g, "9")
    .replace(/\b(?!Month\b)\p{Lu}[\p{L}'’]*/gu, "X");

/** What the upgrade would do to all of these, without doing it. */
export function survey(profiles: Stored[], citations: Stored[]) {
  const seen = () => ({
    dates: { blank: 0, kinds: {} as Count, leftOver: {} as Count },
    places: { blank: 0, read: 0, state: 0, county: 0, leftOver: {} as Count },
  });
  const found = {
    profiles: {
      all: profiles.length,
      toUpgrade: profiles.filter(upgradeProfile).length,
      types: {} as Count,
      ...seen(),
    },
    citations: {
      all: citations.length,
      toUpgrade: citations.filter(upgradeCitation).length,
      ...seen(),
    },
  };
  const look = (
    { dates, places }: ReturnType<typeof seen>,
    item: Stored,
    date?: GenealogyDate,
    place?: Place,
  ) => {
    if (date) add(dates.kinds, date.kind);
    else if ("date" in item) dates.blank++;
    if (date?.kind === "phrase") add(dates.leftOver, patternOf(date.raw));
    if (!place) {
      if ("place" in item) places.blank++;
    } else if (place.parts.length === 0) {
      add(places.leftOver, patternOf(place.raw));
    } else {
      places.read++;
      if (place.state) places.state++;
      if (place.county) places.county++;
    }
  };
  const rawEventAt = (
    rawEvents: (JsonValue | undefined)[],
    i: number,
  ): Stored => {
    const parsed = JsonObject.safeParse(rawEvents[i]);
    return parsed.success ? parsed.data : {};
  };
  for (const profile of profiles) {
    const rawEvents = Array.isArray(profile.events) ? profile.events : [];
    for (const [i, e] of decodeStoredEvents(profile).entries()) {
      const rawEvent = rawEventAt(rawEvents, i);
      look(found.profiles, rawEvent, e.date, e.place);
      add(
        found.profiles.types,
        `${rawEvent.type} → ${e.type}${e.label ? ` (${e.label})` : ""}`,
      );
    }
  }
  for (const c of citations) {
    look(
      found.citations,
      c,
      decodeStoredDate(c.date),
      decodeStoredPlace(c.place),
    );
  }
  return found;
}
