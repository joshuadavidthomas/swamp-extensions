import type { View, ViewClaim, ViewPerson } from "./data/view.ts";

/** Invented people, for tests only. */
export const person = (
  id: string,
  over: Partial<ViewPerson> = {},
): ViewPerson => ({
  id,
  name: id,
  variants: [],
  sex: "unknown",
  status: "deceased",
  places: [],
  story: "",
  records: [],
  ...over,
});
export const link = (
  child: string,
  kind: string,
  parent: string,
  over: Partial<ViewClaim> = {},
): ViewClaim => ({
  claim: `${parent}-${kind}-of-${child}`,
  says: "",
  kind,
  subject: child,
  object: parent,
  status: "draft",
  why: [],
  supports: [],
  contradicts: [],
  ...over,
});
export const APPROVED = {
  status: "signed_off",
  approvedBy: "owner",
  confidence: "proven",
} as const;
export const viewOf = (
  proband: string,
  people: ViewPerson[],
  claims: ViewClaim[] = [],
  over: Partial<View> = {},
): View => ({
  proband,
  probands: [proband],
  at: "2026-01-01T00:00:00Z",
  people,
  claims,
  toReview: [],
  onTrial: [],
  deadEnds: [],
  records: [],
  ...over,
});
