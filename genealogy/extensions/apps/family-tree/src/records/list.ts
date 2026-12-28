import {
  basisCurrent,
  earliestTimestamp,
  isString,
  type JsonValue,
  latestTimestamp,
  rawOf,
  type ReadingBasis,
  type Scan,
} from "../data/stored.ts";
import { plain } from "../ui/text.ts";
import type { Kept, Row } from "./load.ts";

/** Whether anyone has read it. `none`: there is no scan to read. */
export type ReadState = "settled" | "read" | "unread" | "none";
export type FiledRecord = {
  record: string;
  title: string;
  form: string;
  date: string;
  /** When it was first saved here. */
  added: string;
  site: string;
  url: string;
  note: string;
  scans: Scan[];
  state: ReadState;
  /** Claims that cite it, for or against. */
  claims: string[];
  /** People with an event that rests on it. */
  events: string[];
  /** Who it may be about. This is never evidence. */
  mayBe: {
    people: string[];
    /** Somebody said so, or it is only read out of the note. */
    from: "said" | "note";
    by: string;
  };
};
export const isCited = (r: FiledRecord) =>
  r.claims.length > 0 || r.events.length > 0;

/** Our own names for sites, which a download is saved with. */
const SITES = new Map([
  ["familysearch", "FamilySearch"],
  ["newspapers-com", "Newspapers.com"],
  ["fold3", "Fold3"],
  ["findagrave", "Find a Grave"],
  ["census-1950", "1950 census"],
  ["archive-org", "Archive.org"],
  ["loc-newspapers", "Library of Congress"],
]);
/** And for addresses, with everything under them. */
const ADDRESSES: [string, string][] = [
  ["familysearch.org", "FamilySearch"],
  ["newspapers.com", "Newspapers.com"],
  ["fold3.com", "Fold3"],
  ["findagrave.com", "Find a Grave"],
  ["1950census.archives.gov", "1950 census"],
  ["archive.org", "Archive.org"],
  ["loc.gov", "Library of Congress"],
  ["ancestry.com", "Ancestry"],
];
export const NO_SITE = "No website";

/** Where it came from: the site it was downloaded from, or else its link. */
export function siteOf(addedFrom: string, url: string): string {
  // A download says "fold3 123". A file from disk gives its path.
  const site = /^([a-z0-9-]+) /.exec(addedFrom)?.[1];
  const known = site ? SITES.get(site) : undefined;
  if (known) return known;
  if (!/^https?:/i.test(url) || !URL.canParse(url)) return NO_SITE;
  const host = new URL(url).hostname.replace(/^www\./, "");
  return ADDRESSES.find(([address]) =>
    host === address || host.endsWith(`.${address}`)
  )?.[1] ?? host;
}

const text = (value: JsonValue) => isString(value) ? value : "";
const texts = (value: JsonValue) =>
  Array.isArray(value) ? value.filter(isString) : [];

function byOwner(rows: Iterable<Row>, key: (row: Row) => string) {
  const owners = new Map<string, Row[]>();
  for (const row of rows) {
    const list = owners.get(key(row));
    if (list) list.push(row);
    else owners.set(key(row), [row]);
  }
  return owners;
}

const markAt = (m: Row) => text(m.recordedAt) || m.at;

function rowBasis(
  citation: Row,
  scanPages: Row[],
  readablePages: Row[],
  disputeAt: string,
): ReadingBasis {
  const chosen = readablePages.length > 0 ? readablePages : scanPages;
  return {
    scans: chosen.map((p) => text(p.sha256) || text(p.file)).sort(),
    part: text(citation.part).trim() || null,
    disputeAt: disputeAt || null,
  };
}

const isCurrentMark = (
  mark: Row,
  spec: "reading" | "settlement",
  since: string,
  basis: ReadingBasis,
) =>
  mark.spec === spec &&
  (!since || markAt(mark) > since) &&
  basisCurrent(mark.basis, basis);

/** As the extension counts it: a dispute, part change, or new page makes old readings void. */
function stateOf(citation: Row, pages: Row[], marks: Row[]): ReadState {
  const scanPages = pages.filter((p) => p.spec === "scanInfo");
  const readablePages = scanPages.filter((p) => p.read !== false);
  const disputeAt = latestTimestamp(
    marks.filter((m) => m.spec === "dispute").map(markAt),
  );
  const since = latestTimestamp([
    disputeAt,
    text(citation.partChangedAt),
    ...readablePages.map((p) => text(p.added)),
  ]);
  const basis = rowBasis(citation, scanPages, readablePages, disputeAt);
  const readings = marks.filter((m) =>
    isCurrentMark(m, "reading", since, basis)
  );
  if (readings.length === 0) {
    return scanPages.length > 0 ? "unread" : "none";
  }
  const settled = latestTimestamp(
    marks.filter((m) => isCurrentMark(m, "settlement", since, basis))
      .map(markAt),
  );
  return Boolean(settled) && settled >= latestTimestamp(readings.map(markAt))
    ? "settled"
    : "read";
}

/** Every record, the newest first. */
export function buildList(
  kept: Kept,
  idOf: (id: string) => string,
  inNote: (note: string) => string[],
): FiledRecord[] {
  const own = (row: Row) => row.owner;
  const pages = byOwner(kept.page.values(), own);
  const marks = byOwner(kept.mark.values(), own);
  const said = byOwner(kept.mayBe.values(), own);
  const evidence = byOwner(kept.evidence.values(), (e) => text(e.record));
  const events = new Map<string, Set<string>>();
  for (const { owner, records } of kept.event.values()) {
    for (const record of texts(Array.isArray(records) ? records.flat() : [])) {
      events.set(record, (events.get(record) ?? new Set()).add(idOf(owner)));
    }
  }
  return [...kept.citation.values()].map((c): FiledRecord => {
    const record = c.owner;
    const theirs = pages.get(record) ?? [];
    const originals = theirs.filter((p) => p.spec === "scanInfo");
    const scanRank = (row: Row) => (row.spec === "scanInfo" ? 0 : 1);
    const scans = [...theirs].sort((a, b) =>
      scanRank(a) - scanRank(b) ||
      text(a.file).localeCompare(text(b.file), undefined, { numeric: true })
    );
    const note = text(c.note);
    const [mayBe] = said.get(record) ?? [];
    return {
      record,
      title: text(c.title) || record,
      form: text(c.form),
      date: rawOf(c.date) ?? "",
      // Citing it again makes a new version, and its first scan does not.
      added: earliestTimestamp([c.at, ...originals.map((p) => text(p.added))]) ??
        "",
      site: siteOf(text(originals[0]?.addedFrom), text(c.url)),
      url: text(c.url),
      note,
      scans: scans.map((p) => {
        const copy = p.spec === "workingCopy";
        return {
          data: `${copy ? "working-scan" : "scan"}-${p.file}`,
          bytes: Number(p.bytes ?? 0),
          copy,
          made: text(p.made) || undefined,
        };
      }),
      state: stateOf(c, theirs, marks.get(record) ?? []),
      claims: [...new Set((evidence.get(record) ?? []).map(own))],
      events: [...events.get(record) ?? []],
      mayBe: mayBe
        ? {
          people: [...new Set(texts(mayBe.people).map(idOf))],
          from: "said",
          by: text(mayBe.by),
        }
        : { people: inNote(note), from: "note", by: "" },
    };
  }).sort((a, b) =>
    b.added.localeCompare(a.added) || a.record.localeCompare(b.record)
  );
}

export type Status = "" | "on_file" | "unread" | "cited";
export const STATUSES: [Status, string][] = [
  ["", "All records"],
  ["on_file", "On file, not cited"],
  ["unread", "Not read yet"],
  ["cited", "Cited"],
];
function passes(r: FiledRecord, status: Status): boolean {
  switch (status) {
    case "":
      return true;
    case "unread":
      return r.state === "unread";
    case "cited":
      return isCited(r);
    case "on_file":
      return !isCited(r);
  }
}

export type Sought = { text: string; status: Status; site: string };

/** Those with every word in the title, the ID, the note or somebody's name. */
export function findRecords(
  list: readonly FiledRecord[],
  sought: Sought,
  nameOf: (person: string) => string,
): FiledRecord[] {
  const words = plain(sought.text).split(/\s+/).filter(Boolean);
  return list.filter((r) => {
    if (!passes(r, sought.status)) return false;
    if (sought.site && r.site !== sought.site) return false;
    if (words.length === 0) return true;
    const all = plain(
      [
        r.title,
        r.record,
        r.note,
        ...[...r.mayBe.people, ...r.events].flatMap((p) => [p, nameOf(p)]),
      ].join(" "),
    );
    return words.every((word) => all.includes(word));
  });
}

/** Sites in the list, the ones with the most records first. */
export function sitesIn(list: readonly FiledRecord[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const { site } of list) counts.set(site, (counts.get(site) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** What a person's page lists apart from their evidence. */
export const onFileFor = (
  list: readonly FiledRecord[],
  person: string,
): FiledRecord[] =>
  list.filter((r) => !isCited(r) && r.mayBe.people.includes(person));
