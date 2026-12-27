import { z } from "npm:zod@4";
import { all, type JsonRecord, one } from "./runtime.ts";
import { Confidence, confidenceOf, Kind } from "./claim_rules.ts";
import {
  canKnowFirsthand,
  describe,
  type File,
  identities,
  nameOf,
  Review,
} from "./file.ts";
import { eventsOf } from "./domain/events.ts";
import { rawOf } from "./domain/raw.ts";
import { Rank } from "./leads.ts";

/**
 * Everything the family tree app needs before anyone opens a person, in one
 * read. Transcriptions, arguments and scans are left where they are.
 */
const Moment = z.object({
  type: z.string().describe("A baptism may stand in for a birth"),
  date: z.string().optional(),
  place: z.string().optional(),
});
export const View = z.object({
  proband: z.string(),
  probands: z.array(z.string()).default([]).describe(
    "Everyone whose ancestors are researched, the proband first",
  ),
  at: z.string(),
  people: z.array(z.object({
    id: z.string(),
    name: z.string(),
    sameAs: z.string().optional().describe(
      "The ID they go by in the tree, when signed claims say two are one",
    ),
    variants: z.array(z.string()),
    sex: z.string(),
    living: z.boolean().nullable().describe("Null: nobody has said"),
    shareable: z.boolean().nullable().describe("Null: nobody has said"),
    born: Moment.optional(),
    died: Moment.optional(),
    places: z.array(z.string()).describe("Everywhere their events happened"),
    story: z.string().describe("The first words of it"),
    records: z.array(z.string()).describe("Records their events rest on"),
  })),
  claims: z.array(z.object({
    claim: z.string(),
    says: z.string(),
    kind: Kind,
    subject: z.string(),
    object: z.string().optional(),
    status: z.string(),
    approvedBy: z.enum(["owner", "panel"]).optional(),
    confidence: Confidence.optional(),
    firsthand: z.boolean().default(false).describe(
      "Recent enough for the owner to know it from their own life",
    ),
    known: z.boolean().default(false).describe(
      "Settled by the owner knowing it firsthand, not by the records alone",
    ),
    rejected: z.boolean().default(false).describe(
      "The judges turned it down, and nobody has argued it again since",
    ),
    votes: z.string().optional(),
    why: z.array(z.string()),
    supports: z.array(z.string()).describe("Records cited for it"),
    contradicts: z.array(z.string()),
  })),
  toReview: Review.shape.toReview,
  onTrial: Review.shape.onTrial,
  deadEnds: z.array(z.object({
    person: z.string(),
    missing: z.array(z.string()),
    rank: Rank,
    why: z.string(),
    questions: z.array(z.string()),
    investigating: z.boolean(),
    lastTreeCheck: z.string().nullable(),
    treeCheckDue: z.boolean(),
  })),
  records: z.array(z.object({
    record: z.string(),
    title: z.string(),
    form: z.string(),
    date: z.string().optional(),
    shareable: z.boolean().nullable(),
    problem: z.string().nullable(),
    scans: z.array(z.object({
      data: z.string().describe("Name of the stored file"),
      bytes: z.number(),
      copy: z.boolean().describe("A cropped or sharpened working copy"),
    })),
  })).describe("Only the records a claim or an event rests on"),
});
export type View = z.infer<typeof View>;

const SHORT = 220;
const MOST_REASONS = 4;

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= SHORT) return flat;
  return `${flat.slice(0, flat.lastIndexOf(" ", SHORT) + 1 || SHORT).trim()}…`;
}

const flag = (value: JsonRecord[string]): boolean | null =>
  value === true ? true : value === false ? false : null;
/** Swamp stores what it was given, so an old profile may have no flag at all. */
const shareable = (value: JsonRecord[string]): boolean | null =>
  value === "shareable" ? true : value === "private" ? false : null;

export function buildView(
  file: File,
  tree:
    & Pick<View, "proband" | "probands" | "at" | "toReview" | "onTrial">
    & { deadEnds: View["deadEnds"] },
): View {
  const root = identities(file.claims);
  const mentioned = file.claims.flatMap(({ statement: { subject, object } }) =>
    [subject, object].filter((id): id is string => !!id && !id.includes("#"))
  );
  const people = [...new Set([...file.people.keys(), ...mentioned])].map(
    (id): View["people"][number] => {
      const profile = one(file.people.get(id), "profile");
      const events = eventsOf(profile);
      const first = (...types: string[]) => {
        const found = types.map((t) =>
          events.find((e) => e.type === t && (e.date || e.place))
        ).find((e) => e);
        return found && {
          type: found.type,
          date: found.date?.raw,
          place: found.place?.raw,
        };
      };
      const person: View["people"][number] = {
        id,
        name: nameOf(file, id),
        variants: (profile?.variants ?? []) as string[],
        sex: String(profile?.sex ?? "unknown"),
        living: flag(profile?.living),
        shareable: shareable(profile?.visibility),
        born: first("birth", "baptism"),
        died: first("death", "burial"),
        places: [...new Set(events.flatMap((e) => e.place?.raw ?? []))],
        story: shorten(String(profile?.story ?? "")),
        records: [...new Set(events.flatMap((e) => e.records))],
      };
      const canonical = root(id);
      if (canonical !== id) person.sameAs = canonical;
      return person;
    },
  );
  const claims = file.claims.map((c): View["claims"][number] => {
    const cited = (effect: string) =>
      c.evidence.filter((e) => e.effect === effect).map((e) => e.record);
    return {
      claim: c.name,
      says: describe(file, c.statement),
      kind: c.statement.kind,
      subject: c.statement.subject,
      object: c.statement.object,
      status: c.status,
      approvedBy: c.status === "signed_off" ? c.decision?.from : undefined,
      confidence: confidenceOf(c),
      firsthand: canKnowFirsthand(file, c, tree.at),
      known: c.status === "signed_off" && c.decision?.firsthand === true,
      rejected: c.status === "draft" && c.ruling?.outcome === "reject" &&
        c.ruling.at >= (c.case?.at ?? ""),
      votes: c.ruling?.votes,
      why: c.why.slice(0, MOST_REASONS),
      supports: cited("supports"),
      contradicts: cited("contradicts"),
    };
  });
  const linked = new Set([
    ...claims.flatMap((c) => [...c.supports, ...c.contradicts]),
    ...people.flatMap((p) => p.records),
  ]);
  const records = [...linked].flatMap((record): View["records"] => {
    const data = file.recordData.get(record);
    if (!data) return [];
    const citation = one(data, "citation");
    const scans = (spec: string, prefix: string, copy: boolean) =>
      all(data, spec).map((s) => ({
        data: `${prefix}-${s.file}`,
        bytes: Number(s.bytes ?? 0),
        copy,
      }));
    return [{
      record,
      title: String(citation?.title ?? record),
      form: String(citation?.form ?? "unknown"),
      date: rawOf(citation?.date) || undefined,
      shareable: shareable(citation?.visibility),
      problem: file.records.get(record)?.problem ?? null,
      scans: [
        ...scans("scanInfo", "scan", false),
        ...scans("workingCopy", "working-scan", true),
      ],
    }];
  });
  return {
    proband: tree.proband,
    probands: tree.probands,
    at: tree.at,
    people,
    claims,
    toReview: tree.toReview,
    onTrial: tree.onTrial,
    deadEnds: tree.deadEnds.map((d) => ({
      person: d.person,
      missing: d.missing,
      rank: d.rank,
      why: d.why,
      questions: d.questions,
      investigating: d.investigating,
      lastTreeCheck: d.lastTreeCheck,
      treeCheckDue: d.treeCheckDue,
    })),
    records,
  };
}
