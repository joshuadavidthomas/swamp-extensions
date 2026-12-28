import { inOrder, type Participant, type Profile } from "../data/stored.ts";
import type { View } from "../data/view.ts";
import {
  buildFamily,
  type Family,
  idsOf,
  linkNote,
  linkState,
  relationOf,
} from "../tree/pedigree.ts";
import { type Hidden, revealer, whyHidden, type Why } from "./privacy.ts";

export type Audience = "family" | "public";
type Happened = {
  type: string;
  label?: string;
  date?: string;
  place?: string;
  note?: string;
  records?: string[];
  participants?: Participant[];
};
type Row = {
  id: string;
  name: string;
  otherNames: string[];
  sex: string;
  status?: "living" | "deceased" | null;
  /** Every place they fill, nearest first. */
  numbers: string[];
  generation: number | null;
  relation: string;
  link: string;
  events: Happened[];
  story: string;
  children: string[];
  parents: string[];
  evidenceNeeded?: string;
};
type Link = {
  child: string;
  parent: string;
  role: string;
  state: string;
  note: string;
  claim?: string;
  why?: string[];
  supports?: string[];
  contradicts?: string[];
};
type Source = {
  id: string;
  title: string;
  form: string;
  date?: string;
  url?: string;
  problem?: string | null;
  shareable?: boolean | null;
};
export type Tree = {
  version: Audience;
  generatedAt: string;
  treeBuiltAt: string;
  people: Row[];
  links: Link[];
  records: Source[];
};
export type Export = {
  tree: Tree;
  leftOut: Record<Why, number>;
  json: string;
  csv: string;
  /** What to call the files, so that it is clear whose tree they hold. */
  names: { json: string; csv: string };
};

export const STATE_WORDS = {
  owner: "approved by the owner",
  judges: "let in by the judges",
  probable: "probable, not settled",
  draft: "draft, not settled",
} as const;

/** Everyone on file, merged. Some may have been added since the tree was built. */
const everyone = (family: Family, profiles: Map<string, Profile>): string[] => [
  ...new Set(
    [...family.whereIs.keys(), ...family.people.keys(), ...profiles.keys()]
      .map(family.idOf),
  ),
];

function findHiddenPeople(
  family: Family,
  profiles: Map<string, Profile>,
  ancestors: string[],
) {
  const hidden = new Map<string, Hidden>();
  const leftOut = { living: 0 } satisfies Record<Why, number>;
  const summary = (id: string): Profile | null => {
    const p = family.people.get(id);
    return p && p.status ? { name: p.name, status: p.status } : null;
  };
  // An ancestor's story can name anybody, so everyone on file is checked.
  const people = everyone(family, profiles);
  for (const person of people) {
    const ids = idsOf(family, person);
    const full = ids.map((id) => profiles.get(id));
    // The status in the tree and the saved profile must both be deceased.
    const flags = ids.map((id) => summary(id));
    const names = ids.flatMap((id) => [
      id,
      ...[profiles.get(id), family.people.get(id)].flatMap((p) =>
        p ? [p.name, ...p.variants ?? []] : []
      ),
    ]);
    const why = whyHidden(full) ?? whyHidden(flags);
    if (why) hidden.set(person, { names, why });
  }
  // "Mother of Ann Example" is a name that says who her daughter is.
  const named = revealer([...hidden.values()]);
  for (const person of people) {
    const name = profiles.get(person)?.name ?? "";
    if (hidden.has(person) || !named(name)) continue;
    if (
      /\b(of|wife|husband|widow|son|daughter|child|mother|father)\b/i.test(name)
    ) {
      hidden.set(person, { names: [person, name], why: "living" });
    }
  }
  for (const person of ancestors) {
    const theirs = hidden.get(person);
    if (theirs) leftOut[theirs.why]++;
  }
  return { hidden, leftOut };
}

function buildExportLinks(
  family: Family,
  audience: Audience,
  idFor: (person: string) => string | null,
  cited: Set<string>,
): Link[] {
  const links: Link[] = [];
  for (const claim of family.claims.values()) {
    if (claim.kind !== "father" && claim.kind !== "mother") continue;
    if (!claim.object || claim.status === "set_aside") continue;
    const child = idFor(family.idOf(claim.subject));
    const parent = idFor(family.idOf(claim.object));
    if (!child || !parent) continue;
    const link: Link = {
      child,
      parent,
      role: claim.kind,
      state: STATE_WORDS[linkState(claim)],
      note: linkNote(claim),
    };
    // A claim's name and reasons can hold anybody's name.
    if (audience === "family") {
      for (const r of [...claim.supports, ...claim.contradicts]) cited.add(r);
      link.claim = claim.claim;
      link.why = claim.why;
      link.supports = claim.supports;
      link.contradicts = claim.contradicts;
    }
    links.push(link);
  }
  return links;
}

function buildHappenedEvent(
  event: NonNullable<Profile["events"]>[number],
  audience: Audience,
  shared: Map<string, string>,
  cited: Set<string>,
  clean: (text?: string) => string,
): Happened | null {
  const records = event.records.filter((r) => shared.has(r));
  for (const record of records) cited.add(record);
  const type = clean(event.type);
  if (!type) return null;
  const happened: Happened = { type };
  const label = clean(event.label);
  if (label) happened.label = label;
  const date = clean(event.date);
  if (date) happened.date = date;
  const place = clean(event.place);
  if (place) happened.place = place;
  const note = clean(event.note);
  if (note) happened.note = note;
  if (records.length > 0) {
    happened.records = records.map((r) => shared.get(r)!);
  }
  // Nobody asked them whether they may be named.
  if (audience === "family" && event.participants.length > 0) {
    happened.participants = event.participants;
  }
  return happened;
}

function buildPersonRow(params: {
  person: string;
  id: string;
  family: Family;
  profiles: Map<string, Profile>;
  audience: Audience;
  shared: Map<string, string>;
  cited: Set<string>;
  links: Link[];
  reveals: (text: string) => boolean;
  clean: (text?: string) => string;
}): Row {
  const {
    person,
    id,
    family,
    profiles,
    audience,
    shared,
    cited,
    links,
    reveals,
    clean,
  } = params;
  const known = family.people.get(person);
  const saved = idsOf(family, person).flatMap((pid) => profiles.get(pid) ?? []);
  const profile = profiles.get(person);
  const places = family.whereIs.get(person) ?? [];
  const events = inOrder(saved.flatMap((p) => p.events ?? [])).flatMap((e) => {
    const happened = buildHappenedEvent(e, audience, shared, cited, clean);
    return happened ? [happened] : [];
  });
  const deadEnd = family.deadEnds.get(person);
  const row: Row = {
    id,
    name: profile?.name ?? known?.name ?? person,
    otherNames: [
      ...new Set(saved.flatMap((p) => [p.name, ...p.variants ?? []])),
    ].filter((n) => n !== profile?.name && !reveals(n)),
    sex: profile?.sex ?? "unknown",
    numbers: [...new Set(places.map((p) => p.number!))],
    generation: places[0]?.generation ?? null,
    relation: places[0] ? relationOf(places[0].number!) : "",
    link: places[0]?.state ? STATE_WORDS[places[0].state] : "",
    events,
    story: clean(saved.map((p) => p.story).filter(Boolean).join("\n\n")),
    children: links.filter((l) => l.parent === id).map((l) => l.child),
    parents: links.filter((l) => l.child === id).map((l) => l.parent),
  };
  if (audience === "family") {
    row.status = known?.status;
    if (deadEnd) {
      row.evidenceNeeded =
        `No ${deadEnd.missing.join(" or ")} suggested. ${deadEnd.why}`;
    }
  }
  return row;
}

/** The ancestors of one person, and nobody else. */
export function buildExport(
  view: View,
  profiles: Map<string, Profile>,
  audience: Audience,
  now: Date,
  rootId = view.proband,
  shareableRecords?: ReadonlyMap<string, boolean>,
): Export {
  const family = buildFamily(view, rootId);
  const ancestors = [...family.whereIs.keys()].filter((id) =>
    family.whereIs.get(id)![0].number !== null
  );
  const { hidden, leftOut } = audience === "public"
    ? findHiddenPeople(family, profiles, ancestors)
    : { hidden: new Map<string, Hidden>(), leftOut: { living: 0 } };

  const kept = ancestors.filter((p) => !hidden.has(p));
  // IDs are made from names, sometimes of more than one person.
  const ids = new Map(
    kept.map((p, i) => [p, audience === "public" ? `P${i + 1}` : p]),
  );
  const idFor = (person: string) => ids.get(person) ?? null;
  const reveals = audience === "public"
    ? revealer([...hidden.values()])
    : () => false;
  const clean = (text = "") => reveals(text) ? "" : text;

  const cited = new Set<string>();
  const links = buildExportLinks(family, audience, idFor, cited);
  const shared = new Map(view.records.filter((r) =>
    audience === "family" ||
    r.shareable === true &&
      (!shareableRecords || shareableRecords.get(r.record) === true) &&
      !reveals(`${r.title} ${r.record}`)
  ).map((r, i) => [r.record, audience === "public" ? `R${i + 1}` : r.record]));

  const rows = kept.map((person) =>
    buildPersonRow({
      person,
      id: idFor(person)!,
      family,
      profiles,
      audience,
      shared,
      cited,
      links,
      reveals,
      clean,
    })
  );

  const records = view.records.filter((r) =>
    shared.has(r.record) && cited.has(r.record)
  ).map((r): Source => {
    const source: Source = {
      id: shared.get(r.record)!,
      title: r.title,
      form: r.form,
      date: clean(r.date) || undefined,
    };
    if (audience === "family") {
      source.problem = r.problem;
      source.shareable = r.shareable;
    }
    return source;
  });

  const tree: Tree = {
    version: audience,
    generatedAt: now.toISOString(),
    treeBuiltAt: view.at,
    people: rows,
    links,
    records,
  };
  const names = new Map(rows.map((row, i) => [kept[i], row.name]));
  // Even a safe name may be one that somebody living goes by too.
  const sayable = kept.find((p) => !reveals(names.get(p)!));
  const whose = !sayable
    ? ""
    : `-of${sayable === family.root.person ? "" : "-a-descendant-of"}-${
      fileText(names.get(sayable)!)
    }`;
  const end = audience === "public" ? "-public" : "";
  return {
    tree,
    leftOut,
    names: {
      json: `tree${whose}${end}.json`,
      csv: `ancestors${whose}${end}.csv`,
    },
    json: `${JSON.stringify(tree, null, 2)}\n`,
    csv: toCsv(rows, audience),
  };
}

const fileText = (name: string) =>
  name.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60);

const COLUMNS: [string, (row: Row) => string][] = [
  ["ID", (r) => r.id],
  ["Ahnentafel", (r) => r.numbers.join("; ")],
  ["Generation", (r) => String(r.generation ?? "")],
  ["Relation", (r) => r.relation],
  ["Name", (r) => r.name],
  ["Born", (r) => moment(r, "birth", "baptism")],
  ["Died", (r) => moment(r, "death", "burial")],
  ["Link", (r) => r.link],
  ["Child IDs", (r) => r.children.join("; ")],
  ["Parent IDs", (r) => r.parents.join("; ")],
  ["Story", (r) => r.story],
];
const FAMILY_ONLY: typeof COLUMNS = [
  ["Status", (r) => r.status ?? "not said"],
  ["Evidence needed", (r) => r.evidenceNeeded ?? ""],
];

function moment(row: Row, ...types: string[]): string {
  const event = types.map((t) => row.events.find((e) => e.type === t))
    .find((e) => e);
  return [event?.date, event?.place].filter(Boolean).join(", ");
}

function toCsv(rows: Row[], audience: Audience): string {
  const columns = audience === "family" ? [...COLUMNS, ...FAMILY_ONLY] : COLUMNS;
  const cell = (value: string) => {
    // A spreadsheet would run these as formulas.
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [
    columns.map(([title]) => title),
    ...rows.map((row) => columns.map(([, read]) => cell(read(row)))),
  ].map((line) => line.join(",")).join("\r\n") + "\r\n";
}
