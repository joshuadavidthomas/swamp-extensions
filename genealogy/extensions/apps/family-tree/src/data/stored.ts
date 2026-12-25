/** The part of a `DataRecord` this app reads. */
export type Stored = {
  name: string;
  modelName: string;
  specName: string;
  content: unknown;
};
type Fields = Record<string, unknown>;

export type Participant = { person?: string; nameRef?: string; role: string };
/** As the app shows it, whether it was saved in the old shape or the new. */
export type Event = {
  type: string;
  /** What sort: a draft card, say. */
  label?: string;
  /** In the words it was given in. */
  date?: string;
  /** Where it goes on a timeline: YYYY, YYYY-MM or YYYY-MM-DD. */
  sort?: string;
  /** Every year the date mentions or stands for. */
  years: number[];
  place?: string;
  note?: string;
  records: string[];
  participants: Participant[];
};
export type Story = {
  name: string;
  title: string;
  kind: string;
  date?: string;
  sort?: string;
  place?: string;
  people: string[];
  records: string[];
  visibility: string;
  body: string;
  by: string;
};
export type Profile = {
  name: string;
  variants?: string[];
  sex?: string;
  living?: unknown;
  visibility?: unknown;
  events?: Event[];
  story?: string;
};
export type TreeCheck = {
  site: string;
  looked: string;
  result: string;
  by: string;
  at: string;
};
export type Evidence = {
  record: string;
  effect: "supports" | "contradicts";
  direct: boolean;
  informed?: boolean;
  informant?: string;
  names?: string[];
  says: string;
  answer?: string;
  at: string;
};
export type Case = {
  by: string;
  confidence: "proven" | "probable";
  argument: string;
  searched?: string;
  rivals?: { who: string; ruledOutBy?: string }[];
  unread?: string[];
  at: string;
};
export type Verdict = Omit<Case, "confidence"> & {
  model: string;
  vote: "proven" | "probable" | "reject";
  weakestPoint: string;
};
export type Ruling = {
  outcome: string;
  votes: string;
  judges: string[];
  dissent: string[];
  note: string;
  at: string;
};
export type Reading = {
  reader: string;
  text: string;
  blind?: boolean;
  sealed?: boolean;
  unclear?: string[];
  hard?: boolean;
  at: string;
};
export type Settlement = {
  by: string;
  differences: string;
  text: string;
  at: string;
};
export type Citation = {
  title: string;
  form: string;
  visibility?: string;
  date?: string;
  place?: string;
  /** What the document is, and what else it holds. */
  category?: string;
  tags?: string[];
  summary?: string;
  repository?: string;
  locator?: string;
  url?: string;
  copyOf?: string;
  part?: string;
  note?: string;
};
export type Scan = { data: string; bytes: number; copy: boolean; made?: string };

export type Correction = {
  site: string;
  url: string;
  about: string;
  says: string;
  shouldSay: string;
  because: string;
  by: string;
  at: string;
  status: "open" | "reported" | "fixed" | "declined";
  statusAt: string;
};

export type ClaimDetail = {
  name: string;
  reason: string;
  suggestedBy: string;
  evidence: Evidence[];
  case: Case | null;
  verdicts: Verdict[];
  ruling: Ruling | null;
};
export type RecordDetail = {
  name: string;
  citation: Citation | null;
  scans: Scan[];
  /** Readings of the record as it is now. Older ones no longer count. */
  readings: Reading[];
  settlement: Settlement | null;
  dispute: { by: string; reason: string; at: string } | null;
  people: { id: string; name: string; role: string; details?: string }[];
};

const all = <T>(data: Stored[], spec: string) =>
  data.filter((d) => d.specName === spec && d.content !== null &&
    typeof d.content === "object").map((d) => d.content as T);
const one = <T>(data: Stored[], spec: string): T | null =>
  all<T>(data, spec)[0] ?? null;

export function byOwner(data: Stored[]): Map<string, Stored[]> {
  const owners = new Map<string, Stored[]>();
  for (const item of data) {
    const list = owners.get(item.modelName);
    if (list) list.push(item);
    else owners.set(item.modelName, [item]);
  }
  return owners;
}

const text = (value: unknown) =>
  typeof value === "string" && value ? value : undefined;
const texts = (value: unknown) =>
  Array.isArray(value) ? value.flatMap((v) => text(v) ?? []) : [];

/** A date or place in its own words. It used to be only the words. */
export const rawOf = (stored: unknown): string | undefined =>
  text(stored) ?? text((stored as Fields | null | undefined)?.raw);

const YEAR = /(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/g;
function readDate(stored: unknown): Pick<Event, "date" | "sort" | "years"> {
  const date = rawOf(stored);
  const { sort, start, end } = (stored ?? {}) as Record<string, unknown>;
  const said = (date?.match(YEAR) ?? []).map(Number);
  const meant = [start, end].flatMap((part) => {
    const year = (part as Fields | undefined)?.year;
    return typeof year === "number" ? [year] : [];
  });
  return {
    date,
    sort: text(sort) ??
      (date && /^\d{4}(-\d\d){0,2}$/.test(date) ? date : said[0]?.toString()),
    years: [...new Set([...said, ...meant])],
  };
}

export function readEvent(stored: unknown): Event {
  const e = (stored ?? {}) as Fields;
  return {
    type: text(e.type) ?? "event",
    label: text(e.label),
    ...readDate(e.date),
    place: rawOf(e.place),
    note: text(e.note),
    records: [...new Set([...texts(e.records), ...texts([e.record])])],
    participants: Array.isArray(e.participants)
      ? e.participants as Participant[]
      : [],
  };
}

/** Earliest first. What has no date goes last. */
export const inOrder = <T extends { sort?: string }>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    (a.sort ?? "9999").localeCompare(b.sort ?? "9999")
  );

export function readProfile(data: Stored[]): Profile | null {
  const profile = one<Fields>(data, "profile");
  return profile && {
    ...profile as Profile,
    events: Array.isArray(profile.events) ? profile.events.map(readEvent) : [],
  };
}

export const readStories = (data: Stored[]): Story[] =>
  inOrder(
    data.filter((d) => d.specName === "story" && d.content !== null &&
      typeof d.content === "object").map((d): Story => {
        const s = d.content as Fields;
        const { date, sort } = readDate(s.date);
        return {
          name: d.name,
          title: text(s.title) ?? d.name,
          kind: text(s.kind) ?? "",
          date,
          sort,
          place: rawOf(s.place),
          people: texts(s.people),
          records: texts(s.records),
          visibility: text(s.visibility) ?? "private",
          body: text(s.body) ?? "",
          by: text(s.by) ?? "",
        };
      }),
  );

function readCitation(data: Stored[]): Citation | null {
  const citation = one<Fields>(data, "citation");
  return citation && {
    ...citation as Citation,
    date: rawOf(citation.date),
    place: rawOf(citation.place),
  };
}

export const readTreeChecks = (data: Stored[]) =>
  all<TreeCheck>(data, "treeCheck").sort((a, b) => b.at.localeCompare(a.at));

/** Each with whose it is and its own name, by site and then by person. */
export const readCorrections = (data: Stored[]) =>
  data.filter((d) => d.specName === "correction" && d.content !== null &&
    typeof d.content === "object").map((d) => ({
      ...d.content as Correction,
      person: d.modelName,
      name: d.name,
    })).sort((a, b) =>
      a.site.localeCompare(b.site) || a.person.localeCompare(b.person) ||
      a.about.localeCompare(b.about)
    );
export type SavedCorrection = ReturnType<typeof readCorrections>[number];

export function readClaim(name: string, data: Stored[]): ClaimDetail {
  const proposal = one<Fields>(data, "proposal");
  return {
    name,
    reason: String(proposal?.reason ?? ""),
    suggestedBy: String(proposal?.by ?? ""),
    evidence: all<Evidence>(data, "evidence"),
    case: one<Case>(data, "case"),
    verdicts: all<Verdict>(data, "verdict")
      .sort((a, b) => a.at.localeCompare(b.at)),
    ruling: one<Ruling>(data, "ruling"),
  };
}

export function readRecord(name: string, data: Stored[]): RecordDetail {
  const dispute = one<RecordDetail["dispute"] & object>(data, "dispute");
  const pages = all<Fields>(data, "scanInfo");
  const since = [dispute?.at, ...pages.filter((p) => p.read !== false)
    .map((p) => p.at)].map((at) => String(at ?? "")).sort().at(-1)!;
  const scans = (spec: string, prefix: string, copy: boolean) =>
    all<Fields>(data, spec).map((s): Scan => ({
      data: `${prefix}-${s.file}`,
      bytes: Number(s.bytes ?? 0),
      copy,
      made: s.made as string | undefined,
    }));
  return {
    name,
    citation: readCitation(data),
    scans: [
      ...scans("scanInfo", "scan", false),
      ...scans("workingCopy", "working-scan", true),
    ],
    readings: all<Reading>(data, "reading").filter((r) => r.at > since),
    settlement: one<Settlement>(data, "settlement"),
    dispute,
    people: all(data, "name"),
  };
}
