import { z } from "zod";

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

const ObjectSchema = z.looseObject({});
const StringSchema = z.string();
const NonEmptyString = z.string().min(1);
const OptionalNonEmptyString = NonEmptyString.optional().catch(undefined);

const resilientArray = <T>(item: z.ZodType<T>) =>
  z.array(item.optional().catch(undefined)).transform((items) =>
    items.flatMap((entry) => entry === undefined ? [] : [entry])
  ).catch([]);

const NonEmptyStringList = resilientArray(NonEmptyString);

/** A date or place in its own words: either a legacy string or `{ raw }`. */
const StoredRawField = z.union([
  NonEmptyString,
  z.object({ raw: NonEmptyString }).transform((value) => value.raw),
]);
const OptionalRawField = StoredRawField.optional().catch(undefined);

const YEAR = /(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/g;
const ISO_DATE = /^\d{4}(-\d\d){0,2}$/;

const StoredDatePoint = z.object({ year: z.number() });
const StoredDateObject = z.object({
  raw: OptionalNonEmptyString,
  sort: OptionalNonEmptyString,
  start: StoredDatePoint.optional().catch(undefined),
  end: StoredDatePoint.optional().catch(undefined),
});

type ParsedDate = {
  /** In the words it was given in. */
  date?: string;
  /** Where it goes on a timeline: YYYY, YYYY-MM or YYYY-MM-DD. */
  sort?: string;
  /** Every year the date mentions or stands for. */
  years: number[];
};

function normalizeDate(
  date: string | undefined,
  explicitSort?: string,
  startYear?: number,
  endYear?: number,
): ParsedDate {
  const said = (date?.match(YEAR) ?? []).map(Number);
  const meant = [startYear, endYear].flatMap((year) =>
    year === undefined ? [] : [year]
  );
  const inferredSort = date && ISO_DATE.test(date) ? date : said[0]?.toString();
  return {
    date,
    sort: explicitSort ?? inferredSort,
    years: [...new Set([...said, ...meant])],
  };
}

const emptyDate = (): ParsedDate => ({
  date: undefined,
  sort: undefined,
  years: [],
});

const StoredDateSchema = z.union([
  NonEmptyString.transform((raw): ParsedDate => normalizeDate(raw)),
  StoredDateObject.transform((obj): ParsedDate =>
    normalizeDate(obj.raw, obj.sort, obj.start?.year, obj.end?.year)
  ),
]).optional().catch(undefined);

const StoredParticipantSchema = z.union([
  z.strictObject({ person: NonEmptyString, role: z.string() }),
  z.strictObject({ nameRef: NonEmptyString, role: z.string() }),
]);
export type Participant = z.infer<typeof StoredParticipantSchema>;

const ParticipantList = resilientArray(StoredParticipantSchema);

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

const emptyEvent = (): Event => ({
  type: "event",
  label: undefined,
  date: undefined,
  sort: undefined,
  years: [],
  place: undefined,
  note: undefined,
  records: [],
  participants: [],
});

const StoredEventSchema = z.object({
  type: OptionalNonEmptyString,
  label: OptionalNonEmptyString,
  date: StoredDateSchema,
  place: OptionalRawField,
  note: OptionalNonEmptyString,
  record: OptionalNonEmptyString,
  records: NonEmptyStringList,
  participants: ParticipantList,
}).transform((e): Event => {
  const records = e.record
    ? [...new Set([...e.records, e.record])]
    : [...new Set(e.records)];
  return {
    type: e.type ?? "event",
    label: e.label,
    ...(e.date ?? emptyDate()),
    place: e.place,
    note: e.note,
    records,
    participants: e.participants,
  };
});

const PersonStatusSchema = z.enum(["living", "deceased"]);

export type Profile = {
  name: string;
  variants?: string[];
  sex?: string;
  status: "living" | "deceased";
  events?: Event[];
  story?: string;
};

const StoredProfileSchema = z.object({
  name: NonEmptyString.catch(""),
  variants: NonEmptyStringList,
  sex: OptionalNonEmptyString,
  status: PersonStatusSchema.optional().catch(undefined),
  living: z.boolean().optional().catch(undefined),
  events: z.array(StoredEventSchema.optional().catch(undefined)).catch([]),
  story: OptionalNonEmptyString,
}).transform((p): Profile => ({
  name: p.name,
  variants: p.variants,
  sex: p.sex,
  status: p.status ?? (p.living === false ? "deceased" : "living"),
  events: p.events.map((event) => event ?? emptyEvent()),
  story: p.story,
}));

const StoredStorySchema = z.object({
  title: OptionalNonEmptyString,
  kind: NonEmptyString.catch(""),
  date: StoredDateSchema,
  place: OptionalRawField,
  people: NonEmptyStringList,
  records: NonEmptyStringList,
  visibility: NonEmptyString.catch("private"),
  body: NonEmptyString.catch(""),
  by: NonEmptyString.catch(""),
});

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

const StoredTreeCheckSchema = z.object({
  site: z.string(),
  looked: z.string(),
  result: z.string(),
  by: z.string(),
  at: z.string(),
});
export type TreeCheck = z.infer<typeof StoredTreeCheckSchema>;

const StoredProposalSchema = z.object({
  reason: z.string().catch(""),
  by: z.string().catch(""),
});

const StoredEvidenceSchema = z.object({
  record: z.string(),
  effect: z.enum(["supports", "contradicts"]),
  direct: z.boolean().default(false),
  informed: z.boolean().optional(),
  informant: z.string().optional(),
  names: z.array(z.string()).optional(),
  says: z.string().default(""),
  answer: z.string().optional(),
  at: z.string(),
});
export type Evidence = z.infer<typeof StoredEvidenceSchema>;

const StoredCaseSchema = z.object({
  by: z.string().default(""),
  confidence: z.enum(["proven", "probable"]).default("probable"),
  argument: z.string().default(""),
  searched: z.string().optional(),
  rivals: z.array(z.object({
    who: z.string(),
    ruledOutBy: z.string().optional(),
  })).optional(),
  unread: z.array(z.string()).optional(),
  at: z.string(),
});
export type Case = z.infer<typeof StoredCaseSchema>;

const StoredVerdictSchema = StoredCaseSchema.omit({ confidence: true }).extend({
  model: z.string(),
  vote: z.enum(["proven", "probable", "reject"]),
  weakestPoint: z.string().default(""),
});
export type Verdict = z.infer<typeof StoredVerdictSchema>;

const StoredRulingSchema = z.object({
  outcome: z.string(),
  votes: z.string().default(""),
  judges: z.array(z.string()).default([]),
  dissent: z.array(z.string()).default([]),
  note: z.string().default(""),
  at: z.string(),
});
export type Ruling = z.infer<typeof StoredRulingSchema>;

const StoredReadingBasisSchema = z.object({
  scans: z.array(z.string()),
  part: z.string().nullable().optional(),
  disputeAt: z.string().nullable().optional(),
});
export type ReadingBasis = z.infer<typeof StoredReadingBasisSchema>;

const StoredReadingSchema = z.object({
  reader: z.string(),
  text: z.string(),
  blind: z.boolean().optional(),
  sealed: z.boolean().optional(),
  unclear: z.array(z.string()).optional(),
  hard: z.boolean().optional(),
  basis: StoredReadingBasisSchema.optional(),
  at: z.string(),
});
export type Reading = z.infer<typeof StoredReadingSchema>;

const StoredSettlementSchema = z.object({
  by: z.string().default(""),
  differences: z.string().default(""),
  text: z.string().default(""),
  at: z.string(),
});
export type Settlement = z.infer<typeof StoredSettlementSchema>;

const StoredCitationSchema = z.object({
  title: z.string().catch(""),
  form: z.string().catch(""),
  visibility: z.string().optional().catch(undefined),
  date: OptionalRawField,
  place: OptionalRawField,
  /** What the document is, and what else it holds. */
  category: z.string().optional().catch(undefined),
  tags: z.array(z.string()).optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  repository: z.string().optional().catch(undefined),
  locator: z.string().optional().catch(undefined),
  url: z.string().optional().catch(undefined),
  copyOf: z.string().optional().catch(undefined),
  part: z.string().optional().catch(undefined),
  note: z.string().optional().catch(undefined),
});
export type Citation = z.infer<typeof StoredCitationSchema>;

const StoredScanInfoSchema = z.object({
  file: z.string(),
  sha256: z.string().optional(),
  bytes: z.number().catch(0),
  read: z.boolean().optional(),
  at: OptionalNonEmptyString,
  made: z.string().optional(),
});
type StoredScanInfo = z.infer<typeof StoredScanInfoSchema>;

export type Scan = { data: string; bytes: number; copy: boolean; made?: string };

const StoredDisputeSchema = z.object({
  by: z.string().default(""),
  reason: z.string().default(""),
  at: z.string(),
});
type StoredDispute = z.infer<typeof StoredDisputeSchema>;

const StoredNameSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  details: z.string().optional(),
});

const StoredCorrectionSchema = z.object({
  site: z.string(),
  url: z.string(),
  about: z.string(),
  says: z.string(),
  shouldSay: z.string(),
  because: z.string(),
  by: z.string(),
  at: z.string(),
  status: z.enum(["open", "reported", "fixed", "declined"]),
  statusAt: z.string(),
});
export type Correction = z.infer<typeof StoredCorrectionSchema>;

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
  dispute: StoredDispute | null;
  people: z.infer<typeof StoredNameSchema>[];
};

export const isRecord = (value: JsonValue): value is JsonRecord =>
  ObjectSchema.safeParse(value).success;

export const isString = (value: JsonValue): value is string =>
  StringSchema.safeParse(value).success;

export function latestTimestamp(
  values: readonly (string | undefined)[],
): string {
  let latest = "";
  for (const value of values) {
    if (value && value > latest) latest = value;
  }
  return latest;
}

export function earliestTimestamp(
  values: readonly (string | undefined)[],
): string | undefined {
  let earliest: string | undefined;
  for (const value of values) {
    if (!value) continue;
    if (earliest === undefined || value < earliest) earliest = value;
  }
  return earliest;
}

type ParsedEntry<T> = { stored: Stored; value: T };

function allParsedEntries<T>(
  data: Stored[],
  spec: string,
  schema: z.ZodType<T>,
): ParsedEntry<T>[] {
  const results: ParsedEntry<T>[] = [];
  for (const stored of data) {
    if (stored.specName !== spec) continue;
    const parsed = schema.safeParse(stored.content);
    if (parsed.success) results.push({ stored, value: parsed.data });
  }
  return results;
}

const allParsed = <T>(
  data: Stored[],
  spec: string,
  schema: z.ZodType<T>,
): T[] => allParsedEntries(data, spec, schema).map((entry) => entry.value);

const firstParsed = <T>(
  data: Stored[],
  spec: string,
  schema: z.ZodType<T>,
): T | null => allParsed(data, spec, schema)[0] ?? null;

export function byOwner(data: Stored[]): Map<string, Stored[]> {
  const owners = new Map<string, Stored[]>();
  for (const item of data) {
    const list = owners.get(item.modelName);
    if (list) list.push(item);
    else owners.set(item.modelName, [item]);
  }
  return owners;
}

/** A date or place in its own words. It used to be only the words. */
export const rawOf = (stored: JsonValue): string | undefined => {
  const parsed = StoredRawField.safeParse(stored);
  return parsed.success ? parsed.data : undefined;
};

export function readEvent(stored: JsonValue): Event {
  const parsed = StoredEventSchema.safeParse(stored);
  return parsed.success ? parsed.data : emptyEvent();
}

/** Earliest first. What has no date goes last. */
export const inOrder = <T extends { sort?: string }>(items: T[]): T[] =>
  [...items].sort((a, b) => {
    if (a.sort && b.sort) return a.sort.localeCompare(b.sort);
    if (a.sort) return -1;
    if (b.sort) return 1;
    return 0;
  });

export function readShareable(data: Stored[]): boolean {
  return firstParsed(data, "citation", StoredCitationSchema)?.visibility ===
    "shareable";
}

export function readProfile(data: Stored[]): Profile | null {
  return firstParsed(data, "profile", StoredProfileSchema);
}

export const readStories = (data: Stored[]): Story[] =>
  inOrder(
    allParsedEntries(data, "story", StoredStorySchema).map(
      ({ stored, value }): Story => ({
        name: stored.name,
        title: value.title ?? stored.name,
        kind: value.kind,
        date: value.date?.date,
        sort: value.date?.sort,
        place: value.place,
        people: value.people,
        records: value.records,
        visibility: value.visibility,
        body: value.body,
        by: value.by,
      }),
    ),
  );

export function readCitation(data: Stored[]): Citation | null {
  return firstParsed(data, "citation", StoredCitationSchema);
}

export const readTreeChecks = (data: Stored[]): TreeCheck[] =>
  allParsed(data, "treeCheck", StoredTreeCheckSchema)
    .sort((a, b) => b.at.localeCompare(a.at));

/** Each with whose it is and its own name, by site and then by person. */
export const readCorrections = (data: Stored[]) =>
  allParsedEntries(data, "correction", StoredCorrectionSchema)
    .map(({ stored, value }) => ({
      ...value,
      person: stored.modelName,
      name: stored.name,
    }))
    .sort((a, b) =>
      a.site.localeCompare(b.site) || a.person.localeCompare(b.person) ||
      a.about.localeCompare(b.about)
    );
export type SavedCorrection = ReturnType<typeof readCorrections>[number];

export function readClaim(name: string, data: Stored[]): ClaimDetail {
  const proposal = firstParsed(data, "proposal", StoredProposalSchema);
  return {
    name,
    reason: proposal?.reason ?? "",
    suggestedBy: proposal?.by ?? "",
    evidence: allParsed(data, "evidence", StoredEvidenceSchema),
    case: firstParsed(data, "case", StoredCaseSchema),
    verdicts: allParsed(data, "verdict", StoredVerdictSchema)
      .sort((a, b) => a.at.localeCompare(b.at)),
    ruling: firstParsed(data, "ruling", StoredRulingSchema),
  };
}

function currentBasisOf(
  pages: StoredScanInfo[],
  citation: Citation | null,
  dispute: StoredDispute | null,
): ReadingBasis {
  const wanted = pages.filter((p) => p.read !== false);
  const chosen = wanted.length > 0 ? wanted : pages;
  const scans = chosen.map((s) => s.sha256 ?? s.file).sort();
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

const toScans = (
  items: StoredScanInfo[],
  prefix: string,
  copy: boolean,
): Scan[] =>
  items.map((s) => ({
    data: `${prefix}-${s.file}`,
    bytes: s.bytes,
    copy,
    made: s.made,
  }));

export function readRecord(name: string, data: Stored[]): RecordDetail {
  const citation = readCitation(data);
  const dispute = firstParsed(data, "dispute", StoredDisputeSchema);
  const pages = allParsed(data, "scanInfo", StoredScanInfoSchema);
  const copies = allParsed(data, "workingCopy", StoredScanInfoSchema);
  const since = latestTimestamp([
    dispute?.at,
    ...pages.filter((p) => p.read !== false).map((p) => p.at),
  ]);
  const basis = currentBasisOf(pages, citation, dispute);
  const allReadings = allParsed(data, "reading", StoredReadingSchema);
  const readings = allReadings.filter((r) =>
    r.at > since && (!r.basis || basisMatches(r.basis, basis))
  );
  const rawSettlement = firstParsed(data, "settlement", StoredSettlementSchema);
  const readingsStillCurrent = allReadings.length === 0 || readings.length > 0;
  const settlement = rawSettlement && (!since || rawSettlement.at > since) &&
      readingsStillCurrent
    ? rawSettlement
    : null;
  return {
    name,
    citation,
    scans: [
      ...toScans(pages, "scan", false),
      ...toScans(copies, "working-scan", true),
    ],
    readings,
    settlement,
    dispute,
    people: allParsed(data, "name", StoredNameSchema),
  };
}
