import { z } from "zod";
import type { JsonValue } from "./stored.ts";

/** What `tree refresh` writes for this app. Its schema is `_shared/view.ts` in the extension. */
const MomentSchema = z.object({
  type: z.string(),
  date: z.string().optional(),
  place: z.string().optional(),
});
export type Moment = z.infer<typeof MomentSchema>;

/** Whether a person is living or deceased. */
const PersonStatusSchema = z.enum(["living", "deceased"]);
export type PersonStatus = z.infer<typeof PersonStatusSchema>;

export type ViewPerson = {
  id: string;
  name: string;
  /** The ID they go by in the tree, when signed claims say two are one. */
  sameAs?: string;
  variants: string[];
  sex: string;
  /** Null: no profile on file yet. */
  status: PersonStatus | null;
  born?: Moment;
  died?: Moment;
  places: string[];
  story: string;
  records: string[];
};

function resolvePersonStatus(
  status: PersonStatus | null | undefined,
  living: boolean | null | undefined,
): PersonStatus | null {
  if (status !== undefined) return status;
  if (living === false) return "deceased";
  if (living === true) return "living";
  return null;
}

const ViewPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  sameAs: z.string().optional(),
  variants: z.array(z.string()),
  sex: z.string(),
  status: PersonStatusSchema.nullable().optional(),
  living: z.boolean().nullable().optional(),
  born: MomentSchema.optional(),
  died: MomentSchema.optional(),
  places: z.array(z.string()),
  story: z.string(),
  records: z.array(z.string()),
}).transform(({ living, status, ...rest }): ViewPerson => ({
  ...rest,
  status: resolvePersonStatus(status, living),
}));

const ConfidenceSchema = z.enum(["proven", "probable"]);

const ViewClaimSchema = z.object({
  claim: z.string(),
  says: z.string(),
  kind: z.string(),
  subject: z.string(),
  object: z.string().optional(),
  status: z.string(),
  approvedBy: z.enum(["owner", "panel"]).optional(),
  confidence: ConfidenceSchema.optional(),
  /** Recent enough for the owner to know it from their own life. */
  firsthand: z.boolean().optional(),
  /** Settled by the owner knowing it, not by the records alone. */
  known: z.boolean().optional(),
  /** The judges turned it down. Missing in a view saved before this was. */
  rejected: z.boolean().optional(),
  votes: z.string().optional(),
  why: z.array(z.string()),
  supports: z.array(z.string()),
  contradicts: z.array(z.string()),
});
export type ViewClaim = z.infer<typeof ViewClaimSchema>;

const WaitingSchema = z.object({
  claim: z.string(),
  says: z.string(),
  confidence: ConfidenceSchema,
  why: z.array(z.string()),
  votes: z.string().default(""),
  dissent: z.array(z.string()).default([]),
});
export type Waiting = z.infer<typeof WaitingSchema>;

const OnTrialSchema = z.object({
  claim: z.string(),
  says: z.string(),
  judged: z.array(z.string()),
});

const RankSchema = z.enum(["hot", "warm", "needs_owner", "cold"]);
export type Rank = z.infer<typeof RankSchema>;

const DeadEndSchema = z.object({
  person: z.string(),
  missing: z.array(z.string()),
  rank: RankSchema,
  why: z.string(),
  questions: z.array(z.string()),
  investigating: z.boolean(),
  lastTreeCheck: z.string().nullable(),
  treeCheckDue: z.boolean(),
});
export type DeadEnd = z.infer<typeof DeadEndSchema>;

const ViewScanSchema = z.object({
  data: z.string(),
  bytes: z.number(),
  copy: z.boolean(),
});
export type ViewScan = z.infer<typeof ViewScanSchema>;

const ViewRecordSchema = z.object({
  record: z.string(),
  title: z.string(),
  form: z.string(),
  date: z.string().optional(),
  shareable: z.boolean().nullable(),
  problem: z.string().nullable(),
  scans: z.array(ViewScanSchema),
});
export type ViewRecord = z.infer<typeof ViewRecordSchema>;

export const ViewSchema = z.object({
  proband: z.string(),
  /** Everyone whose ancestors are researched. Missing in an older view. */
  probands: z.array(z.string()).optional(),
  at: z.string(),
  people: z.array(ViewPersonSchema),
  claims: z.array(ViewClaimSchema),
  toReview: z.array(WaitingSchema),
  onTrial: z.array(OnTrialSchema),
  deadEnds: z.array(DeadEndSchema),
  records: z.array(ViewRecordSchema),
});
export type View = z.infer<typeof ViewSchema>;

/** An older version of the extension may have written something else. */
export function readView(content: JsonValue): View | null {
  const parsed = ViewSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
}
