import type { ViewClaim } from "../data/view.ts";
import { type Family, linkState, ORDER } from "./pedigree.ts";

const ROLES = ["father", "mother"] as const;
type Role = typeof ROLES[number];

/** Nobody has thrown the claim out: not the owner, the judges or an agent. */
const stands = (c: ViewClaim) =>
  c.status !== "set_aside" && c.status !== "sent_back" && !c.rejected;
const sureness = (c: ViewClaim) => ORDER.indexOf(linkState(c));
const surest = (claims: ViewClaim[]) =>
  claims.reduce((a, b) => sureness(b) < sureness(a) ? b : a);
const weakest = (claims: ViewClaim[]) =>
  claims.reduce((a, b) => sureness(b) > sureness(a) ? b : a);

export type Spouse = { person: string; claim: ViewClaim };
export function spousesOf(family: Family, person: string): Spouse[] {
  const found = new Map<string, ViewClaim[]>();
  for (const c of family.claims.values()) {
    if (c.kind !== "spouse" || !c.object || !stands(c)) continue;
    const a = family.idOf(c.subject);
    const b = family.idOf(c.object);
    if (a === b || a !== person && b !== person) continue;
    const other = a === person ? b : a;
    found.set(other, [...found.get(other) ?? [], c]);
  }
  return [...found].map(([other, claims]) => ({
    person: other,
    claim: surest(claims),
  }));
}

export type Sibling = {
  person: string;
  /** "Same parents", "Half, same mother", or only "Same mother". */
  shares: string;
  /** The least certain of the links this rests on. */
  claim: ViewClaim;
};

/**
 * Children of the same father or mother. Someone with rival candidates for a
 * parent shares that parent with nobody until one of them is approved.
 */
export function siblingsOf(family: Family, person: string): Sibling[] {
  const links = new Map<string, ViewClaim[]>();
  // Two IDs that may turn out to be one person, by any chain of claims.
  const canonical = new Map<string, string>();
  const findRoot = (id: string): string => {
    const to = canonical.get(id);
    return to === undefined ? id : findRoot(to);
  };
  for (const c of family.claims.values()) {
    if (!c.object || !stands(c)) continue;
    const subject = family.idOf(c.subject);
    const object = family.idOf(c.object);
    if (c.kind === "father" || c.kind === "mother") {
      links.set(subject, [...links.get(subject) ?? [], c]);
    } else if (
      c.kind === "same_person" && findRoot(subject) !== findRoot(object)
    ) {
      canonical.set(findRoot(subject), findRoot(object));
    }
  }
  const maybeSame = (a: string, b: string) => findRoot(a) === findRoot(b);

  const parentOf = (child: string, role: Role) => {
    const all = (links.get(child) ?? []).filter((c) => c.kind === role);
    const approved = all.filter((c) => c.status === "signed_off");
    const claims = approved.length > 0 ? approved : all;
    const who = new Set(claims.map((c) => family.idOf(c.object!)));
    return who.size === 1
      ? { person: [...who][0], claim: surest(claims) }
      : null;
  };
  const parentsOf = (child: string) => ({
    father: parentOf(child, "father"),
    mother: parentOf(child, "mother"),
  });

  const ours = parentsOf(person);
  const found: Sibling[] = [];
  for (const other of links.keys()) {
    if (maybeSame(other, person)) continue;
    const theirs = parentsOf(other);
    const shared = ROLES.filter((role) =>
      ours[role] && ours[role].person === theirs[role]?.person
    );
    if (shared.length === 0) continue;
    const claims = (roles: readonly Role[]) =>
      roles.flatMap((role) => [ours[role]!.claim, theirs[role]!.claim]);
    if (shared.length === 2) {
      found.push({
        person: other,
        shares: "Same parents",
        claim: weakest(claims(ROLES)),
      });
      continue;
    }
    const [role] = shared;
    const rest = role === "father" ? "mother" : "father";
    const half = ours[rest] && theirs[rest] &&
      !maybeSame(ours[rest].person, theirs[rest].person);
    found.push({
      person: other,
      shares: half ? `Half, same ${role}` : `Same ${role}`,
      claim: weakest(claims(half ? ROLES : shared)),
    });
  }
  const full = (s: Sibling) => s.shares === "Same parents" ? 0 : 1;
  return found.sort((a, b) => full(a) - full(b));
}
