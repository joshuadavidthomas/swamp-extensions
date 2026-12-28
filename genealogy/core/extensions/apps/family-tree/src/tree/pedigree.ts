import type { DeadEnd, View, ViewClaim, ViewPerson } from "../data/view.ts";
import { plain } from "../ui/text.ts";

/** How far a link can be trusted. Only the first two are settled. */
export type LinkState = "owner" | "judges" | "probable" | "draft";

export function linkState(claim: ViewClaim): LinkState {
  if (claim.status === "signed_off" && claim.confidence === "proven") {
    return claim.approvedBy === "panel" ? "judges" : "owner";
  }
  const stands = claim.status === "signed_off" || claim.status === "ready";
  return stands && claim.confidence === "probable" ? "probable" : "draft";
}
export const isSettled = (state: LinkState) =>
  state === "owner" || state === "judges";

/** What the state alone leaves out, such as who approved a probable link. */
export function linkNote(claim: ViewClaim): string {
  switch (claim.status) {
    case "signed_off":
      if (claim.confidence === "probable") return "approved as probable";
      if (claim.known) return "known firsthand";
      return "";
    case "ready":
      return "waiting for review";
    case "changed":
      return "approval lapsed";
    case "sent_back":
      return "sent back";
    case "set_aside":
      return "set aside";
    default:
      return claim.confidence ? `argued as ${claim.confidence}` : "";
  }
}

/** One spot in the pedigree. A person can fill more than one. */
export type Place = {
  key: string;
  /** Ahnentafel number (father 2n, mother 2n+1), null for descendants. */
  number: string | null;
  generation: number;
  person: string;
  via: ViewClaim | null;
  state: LinkState | null;
  /** Every link from here down to the start is settled. */
  settled: boolean;
  /** How many people are suggested for this spot. */
  candidates: number;
  towardRoot: string | null;
  children: Place[];
  parents: Place[];
};

export type Family = {
  root: Place;
  places: Map<string, Place>;
  /** Where each person is, nearest first. */
  whereIs: Map<string, Place[]>;
  people: Map<string, ViewPerson>;
  claims: Map<string, ViewClaim>;
  byParent: Map<string, ViewClaim[]>;
  deadEnds: Map<string, DeadEnd>;
  /** The one ID someone goes by. */
  idOf: (id: string) => string;
};

/** The surest first. */
export const ORDER: LinkState[] = ["owner", "judges", "probable", "draft"];
/** Bad drafts can loop or fan out; past this nobody could read it anyway. */
const MOST_PLACES = 5000;

/** The people a tree is kept for, the default first and nobody twice. */
export function rootsOf(view: View): string[] {
  const sameAs = new Map(view.people.map((p) => [p.id, p.sameAs]));
  const listed = Array.isArray(view.probands) ? view.probands : [];
  return [
    ...new Set([view.proband, ...listed].map((id) => sameAs.get(id) ?? id)),
  ];
}

/** Whose tree to show, when a link asks for someone. Null if nobody has that ID. */
export function rootFor(view: View, asked: string): string | null {
  const found = view.people.find((p) => p.id === asked);
  return found ? found.sameAs ?? found.id : null;
}

export function buildFamily(view: View, rootId = view.proband): Family {
  const people = new Map(view.people.map((p) => [p.id, p]));
  const idOf = (id: string) => people.get(id)?.sameAs ?? id;
  const links = new Map<string, ViewClaim[]>();
  const byParent = new Map<string, ViewClaim[]>();
  for (const claim of view.claims) {
    const parent = claim.kind === "father" || claim.kind === "mother";
    if (!parent || !claim.object || claim.status === "set_aside") continue;
    const child = idOf(claim.subject);
    links.set(child, [...links.get(child) ?? [], claim]);
    const id = idOf(claim.object);
    const children = byParent.get(id) ?? [];
    children.push(claim);
    byParent.set(id, children);
  }
  const roleOrder = (c: ViewClaim) => (c.kind === "father" ? 0 : 1);
  const compareParentClaims = (a: ViewClaim, b: ViewClaim) =>
    roleOrder(a) - roleOrder(b) ||
    ORDER.indexOf(linkState(a)) - ORDER.indexOf(linkState(b));

  const places = new Map<string, Place>();
  const whereIs = new Map<string, Place[]>();
  const add = (place: Place) => {
    places.set(place.key, place);
    const known = whereIs.get(place.person);
    if (known) known.push(place);
    else whereIs.set(place.person, [place]);
    return place;
  };
  const root = add({
    key: "1",
    number: "1",
    generation: 1,
    person: idOf(rootId),
    via: null,
    state: null,
    settled: true,
    candidates: 1,
    towardRoot: null,
    children: [],
    parents: [],
  });
  const queue = [root];
  for (const place of queue) {
    const line = new Set<string>();
    for (
      let p: Place | undefined = place;
      p;
      p = places.get(p.towardRoot ?? "")
    ) {
      line.add(p.person);
    }
    const claims = [...links.get(place.person) ?? []]
      .sort(compareParentClaims);
    const seen = new Set<string>();
    for (const via of claims) {
      const person = idOf(via.object!);
      const role = `${via.kind} ${person}`;
      // The better of two claims that say the same thing speaks for both.
      if (line.has(person) || seen.has(role)) continue;
      if (places.size >= MOST_PLACES) break;
      seen.add(role);
      const state = linkState(via);
      const parent = add({
        key: `${place.key}/${via.claim}`,
        number: String(
          BigInt(place.number!) * 2n + (via.kind === "mother" ? 1n : 0n),
        ),
        generation: place.generation + 1,
        person,
        via,
        state,
        settled: place.settled && isSettled(state),
        candidates: new Set(
          claims.filter((c) => c.kind === via.kind).map((c) => idOf(c.object!)),
        ).size,
        towardRoot: place.key,
        children: [],
        parents: [],
      });
      place.parents.push(parent);
      queue.push(parent);
    }
  }
  // Traverse outward once per child, nearest generation first. A loop through
  // the root or one of its ancestors must never turn them into a descendant.
  const descendants = [root];
  for (const place of descendants) {
    const claims = childrenOf({ byParent }, place.person);
    for (
      const via of [...claims].sort((a, b) =>
        ORDER.indexOf(linkState(a)) - ORDER.indexOf(linkState(b))
      )
    ) {
      if (places.size >= MOST_PLACES) break;
      const person = idOf(via.subject);
      if (whereIs.has(person)) continue;
      const state = linkState(via);
      const child = add({
        key: `child/${person}`,
        number: null,
        generation: place.generation + 1,
        person,
        via,
        state,
        settled: place.settled && isSettled(state),
        candidates: 1,
        towardRoot: place.key,
        children: [],
        parents: [],
      });
      place.children.push(child);
      descendants.push(child);
    }
  }
  return {
    byParent,
    root,
    places,
    whereIs,
    people,
    claims: new Map(view.claims.map((c) => [c.claim, c])),
    deadEnds: new Map(view.deadEnds.map((d) => [d.person, d])),
    idOf,
  };
}

/**
 * People no chain of parents, children and spouses ties to any of the trees.
 * Someone in another person's tree isn't lost, so they aren't here.
 */
export function unlinked(family: Family, roots: string[]): ViewPerson[] {
  const next = new Map<string, string[]>();
  for (const { kind, subject, object, status } of family.claims.values()) {
    if (!object || status === "set_aside") continue;
    if (kind !== "father" && kind !== "mother" && kind !== "spouse") continue;
    const a = family.idOf(subject);
    const b = family.idOf(object);
    next.set(a, [...next.get(a) ?? [], b]);
    next.set(b, [...next.get(b) ?? [], a]);
  }
  const linked = new Set(roots.map(family.idOf));
  for (const id of linked) {
    for (const other of next.get(id) ?? []) linked.add(other);
  }
  return [...family.people.values()]
    .filter((p) => !p.sameAs && !linked.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const nameOf = (family: Family, id: string) =>
  family.people.get(id)?.name ?? id;

/** Keys of everyone between a place and the start, so that it can be shown. */
export function lineBelow(family: Family, key: string): string[] {
  const line: string[] = [];
  let at = family.places.get(key)?.towardRoot ?? null;
  while (at) {
    line.push(at);
    at = family.places.get(at)?.towardRoot ?? null;
  }
  return line;
}

const greatPrefix = (n: number) => (n > 1 ? `${n}× ` : "");
export function relationAt(place: Place): string {
  if (place.number !== null) return relationOf(place.number);
  const depth = place.generation - 1;
  if (depth === 1) return "Child";
  if (depth === 2) return "Grandchild";
  return depth === 3
    ? "Great-grandchild"
    : `${greatPrefix(depth - 2)}great-grandchild`;
}

function ancestorWord(steps: number, last: "father" | "mother"): string {
  if (steps === 1) return last;
  const greats = steps - 2;
  if (greats === 0) return `grand${last}`;
  return `${greatPrefix(greats)}great-grand${last}`;
}

/** "Great-grandmother (father's mother's mother)". */
export function relationOf(number: string): string {
  const steps = BigInt(number).toString(2).slice(1);
  if (steps === "") return "Start of the tree";
  const last = steps.endsWith("1") ? "mother" : "father";
  const word = ancestorWord(steps.length, last);
  const path = [...steps].map((s) => s === "1" ? "mother" : "father");
  const named = word[0].toUpperCase() + word.slice(1);
  return path.length > 1 && path.length < 5
    ? `${named} (${path.join("'s ")})`
    : named;
}

function wordScore(
  word: string,
  name: string,
  names: string,
  facts: string,
  story: string,
): number {
  if (name.split(/\s+/).some((w) => w.startsWith(word))) return 1;
  if (names.includes(word)) return 2;
  if (facts.includes(word)) return 4;
  if (story.includes(word)) return 8;
  return 0;
}

function compareNearness(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** People matching every word, best first: names, then places, then stories. */
export function search(family: Family, text: string, most = 30): ViewPerson[] {
  const words = plain(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { person: ViewPerson; score: number }[] = [];
  for (const person of family.people.values()) {
    if (person.sameAs) continue;
    const name = plain(person.name);
    const names = plain([person.name, ...person.variants].join(" "));
    const facts = plain(
      [
        person.id,
        person.born?.date,
        person.died?.date,
        ...person.places,
        ...(family.whereIs.get(person.id) ?? []).flatMap((p) =>
          p.number ? [`#${p.number}`] : []
        ),
      ].join(" "),
    );
    const story = plain(person.story);
    let score = 0;
    for (const word of words) {
      const found = wordScore(word, name, names, facts, story);
      if (found === 0) {
        score = 0;
        break;
      }
      score += found;
    }
    if (score > 0) scored.push({ person, score });
  }
  const nearness = (p: ViewPerson) =>
    family.whereIs.get(p.id)?.[0].generation ?? Infinity;
  return scored.sort((a, b) =>
    a.score - b.score ||
    compareNearness(nearness(a.person), nearness(b.person)) ||
    a.person.name.localeCompare(b.person.name)
  ).slice(0, most).map((s) => s.person);
}

/** Every claim about someone, under each ID they are known by. */
export function claimsAbout(family: Family, person: string): ViewClaim[] {
  const isThem = (id?: string) => !!id && family.idOf(id) === person;
  return [...family.claims.values()].filter((c) =>
    c.kind === "father" || c.kind === "mother"
      ? isThem(c.subject)
      : isThem(c.subject) || isThem(c.object)
  );
}
export const childrenOf = (
  family: Pick<Family, "byParent">,
  person: string,
): ViewClaim[] => family.byParent.get(person) ?? [];
export const idsOf = (
  family: Family,
  person: string,
): string[] => [
  person,
  ...[...family.people.values()]
    .filter((p) => p.sameAs === person).map((p) => p.id),
];
