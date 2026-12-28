/** The part of a `DataRecord` this app reads. */
export type Stored = {
  name: string;
  modelName: string;
  specName: string;
  content: unknown;
};
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonRecord = { readonly [key: string]: JsonValue };

export const isRecord = (value: JsonValue): value is JsonRecord =>
  value !== null && value !== undefined && Object(value) === value &&
  !Array.isArray(value);

export const isString = (value: JsonValue): value is string =>
  value !== null && value !== undefined && Object(value) !== value &&
  value.constructor === String;

const isNumber = (value: JsonValue): value is number =>
  Number.isFinite(value);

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
  status: "living" | "deceased";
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
export type ReadingBasis = {
  scans: string[];
  part?: string | null;
  disputeAt?: string | null;
};
export type Reading = {
  reader: string;
  text: string;
  blind?: boolean;
  sealed?: boolean;
  unclear?: string[];
  hard?: boolean;
  basis?: ReadingBasis;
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
  data.filter((d) =>
    d.specName === spec && d.content !== null &&
    Object(d.content) === d.content
  ).map((d) => d.content as T);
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

const text = (value: JsonValue) =>
  isString(value) && value ? value : undefined;
const texts = (value: JsonValue) =>
  Array.isArray(value) ? value.flatMap((v) => text(v) ?? []) : [];

/** A date or place in its own words. It used to be only the words. */
export const rawOf = (stored: JsonValue): string | undefined =>
  text(stored) ?? (isRecord(stored) ? text(stored.raw) : undefined);

const YEAR = /(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/g;
function readDate(stored: JsonValue): Pick<Event, "date" | "sort" | "years"> {
  const date = rawOf(stored);
  const record = isRecord(stored) ? stored : undefined;
  const sort = record?.sort;
  const start = record?.start;
  const end = record?.end;
  const said = (date?.match(YEAR) ?? []).map(Number);
  const meant = [start, end].flatMap((part) => {
    const year = isRecord(part) ? part.year : undefined;
    return isNumber(year) ? [year] : [];
  });
  return {
    date,
    sort: text(sort) ??
      (date && /^\d{4}(-\d\d){0,2}$/.test(date) ? date : said[0]?.toString()),
    years: [...new Set([...said, ...meant])],
  };
}

export function readEvent(stored: JsonValue): Event {
  const e = isRecord(stored) ? stored : undefined;
  return {
    type: text(e?.type) ?? "event",
    label: text(e?.label),
    ...readDate(e?.date),
    place: rawOf(e?.place),
    note: text(e?.note),
    records: [...new Set([...texts(e?.records), ...texts([e?.record])])],
    participants: Array.isArray(e?.participants)
      ? e.participants as Participant[]
      : [],
  };
}

/** Earliest first. What has no date goes last. */
export const inOrder = <T extends { sort?: string }>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    (a.sort ?? "9999").localeCompare(b.sort ?? "9999")
  );

function profileStatus(profile: JsonRecord): "living" | "deceased" {
  if (profile.status === "deceased") return "deceased";
  if (profile.status === "living") return "living";
  return profile.living === false ? "deceased" : "living";
}

export function readShareable(data: Stored[]): boolean {
  const citation = one<JsonRecord>(data, "citation");
  return citation?.visibility === "shareable";
}

export function readProfile(data: Stored[]): Profile | null {
  const profile = one<JsonRecord>(data, "profile");
  if (!profile) return null;
  return {
    name: text(profile.name) ?? "",
    variants: texts(profile.variants),
    sex: text(profile.sex),
    status: profileStatus(profile),
    events: Array.isArray(profile.events) ? profile.events.map(readEvent) : [],
    story: text(profile.story),
  };
}

export const readStories = (data: Stored[]): Story[] =>
  inOrder(
    data.filter((d) =>
      d.specName === "story" && d.content !== null &&
      Object(d.content) === d.content
    ).map((d): Story => {
      const s = d.content as JsonRecord;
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
  const citation = one<JsonRecord>(data, "citation");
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
  data.filter((d) =>
    d.specName === "correction" && d.content !== null &&
    Object(d.content) === d.content
  ).map((d) => ({
    ...d.content as Correction,
    person: d.modelName,
    name: d.name,
  })).sort((a, b) =>
    a.site.localeCompare(b.site) || a.person.localeCompare(b.person) ||
    a.about.localeCompare(b.about)
  );
export type SavedCorrection = ReturnType<typeof readCorrections>[number];

export function readClaim(name: string, data: Stored[]): ClaimDetail {
  const proposal = one<JsonRecord>(data, "proposal");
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

function currentBasisOf(
  pages: JsonRecord[],
  citation: Citation | null,
  dispute: RecordDetail["dispute"],
): ReadingBasis {
  const wanted = pages.filter((p) => p.read !== false);
  const chosen = wanted.length > 0 ? wanted : pages;
  const scans = chosen.map((s) => String(s.sha256 ?? s.file)).sort();
  return {
    scans,
    part: citation?.part?.trim() || null,
    disputeAt: dispute?.at ?? null,
  };
}

function basisMatches(a: ReadingBasis, b: ReadingBasis): boolean {
  return (a.part ?? null) === (b.part ?? null) &&
    (a.disputeAt ?? null) === (b.disputeAt ?? null) &&
    a.scans.length === b.scans.length &&
    a.scans.every((s, i) => s === b.scans[i]);
}

export function readRecord(name: string, data: Stored[]): RecordDetail {
  const citation = readCitation(data);
  const dispute = one<RecordDetail["dispute"] & object>(data, "dispute");
  const pages = all<JsonRecord>(data, "scanInfo");
  const since = [dispute?.at, ...pages.filter((p) => p.read !== false)
    .map((p) => p.at)].map((at) => String(at ?? "")).sort().at(-1)!;
  const basis = currentBasisOf(pages, citation, dispute);
  const scans = (spec: string, prefix: string, copy: boolean) =>
    all<JsonRecord>(data, spec).map((s): Scan => ({
      data: `${prefix}-${s.file}`,
      bytes: Number(s.bytes ?? 0),
      copy,
      made: s.made as string | undefined,
    }));
  const allReadings = all<Reading>(data, "reading");
  const readings = allReadings.filter((r) =>
    r.at > since && (!r.basis || basisMatches(r.basis, basis))
  );
  const rawSettlement = one<Settlement>(data, "settlement");
  const settlement = rawSettlement && (!since || rawSettlement.at > since) &&
      !(allReadings.length > 0 && readings.length === 0)
    ? rawSettlement
    : null;
  return {
    name,
    citation,
    scans: [
      ...scans("scanInfo", "scan", false),
      ...scans("workingCopy", "working-scan", true),
    ],
    readings,
    settlement,
    dispute,
    people: all(data, "name"),
  };
}
