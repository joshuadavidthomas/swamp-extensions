/** What `tree refresh` writes for this app. Its schema is `_lib/view.ts` in the extension. */
export type Moment = { type: string; date?: string; place?: string };
export type ViewPerson = {
  id: string;
  name: string;
  /** The ID they go by in the tree, when signed claims say two are one. */
  sameAs?: string;
  variants: string[];
  sex: string;
  /** Null: nobody has said. */
  living: boolean | null;
  shareable: boolean | null;
  born?: Moment;
  died?: Moment;
  places: string[];
  story: string;
  records: string[];
};
export type ViewClaim = {
  claim: string;
  says: string;
  kind: string;
  subject: string;
  object?: string;
  status: string;
  approvedBy?: "owner" | "panel";
  confidence?: "proven" | "probable";
  /** Recent enough for the owner to know it from their own life. */
  firsthand?: boolean;
  /** Settled by the owner knowing it, not by the records alone. */
  known?: boolean;
  /** The judges turned it down. Missing in a view saved before this was. */
  rejected?: boolean;
  votes?: string;
  why: string[];
  supports: string[];
  contradicts: string[];
};
export type Waiting = {
  claim: string;
  says: string;
  confidence: "proven" | "probable";
  why: string[];
  votes: string;
  dissent: string[];
};
export type Rank = "hot" | "warm" | "needs_owner" | "cold";
export type DeadEnd = {
  person: string;
  missing: string[];
  rank: Rank;
  why: string;
  questions: string[];
  investigating: boolean;
  lastTreeCheck: string | null;
  treeCheckDue: boolean;
};
export type ViewScan = { data: string; bytes: number; copy: boolean };
export type ViewRecord = {
  record: string;
  title: string;
  form: string;
  date?: string;
  shareable: boolean | null;
  problem: string | null;
  scans: ViewScan[];
};
export type View = {
  proband: string;
  /** Everyone whose ancestors are researched. Missing in an older view. */
  probands?: string[];
  at: string;
  people: ViewPerson[];
  claims: ViewClaim[];
  toReview: Waiting[];
  onTrial: { claim: string; says: string; judged: string[] }[];
  deadEnds: DeadEnd[];
  records: ViewRecord[];
};

/** An older version of the extension may have written something else. */
export function readView(content: unknown): View | null {
  if (content === null || typeof content !== "object") return null;
  const view = content as Record<string, unknown>;
  const lists = [
    "people",
    "claims",
    "toReview",
    "onTrial",
    "deadEnds",
    "records",
  ];
  return typeof view.proband === "string" && typeof view.at === "string" &&
      lists.every((key) => Array.isArray(view[key]))
    ? content as View
    : null;
}
