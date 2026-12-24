import type { Event, Profile } from "../data/stored.ts";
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
type Row = {
  id: string;
  name: string;
  otherNames: string[];
  sex: string;
  living?: boolean | null;
  shareable?: boolean | null;
  /** Every place they fill, nearest first. */
  numbers: string[];
  generation: number | null;
  relation: string;
  link: string;
  events: Event[];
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
};

export const STATE_WORDS = {
  owner: "approved by the owner",
  judges: "let in by the judges",
  probable: "probable, not settled",
  draft: "draft, not settled",
} as const;

/** People, merged, in the order they come in the tree and then by name. */
function everyone(family: Family): string[] {
  const rest = [...family.people.values()]
    .filter((p) => !p.sameAs && !family.whereIs.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name)).map((p) => p.id);
  return [...family.whereIs.keys(), ...rest];
}

export function buildExport(
  view: View,
  profiles: Map<string, Profile>,
  audience: Audience,
  now: Date,
): Export {
  const family = buildFamily(view);
  const people = everyone(family);
  const leftOut: Record<Why, number> = { living: 0, private: 0, unclear: 0 };

  const summary = (id: string): Profile | null => {
    const p = family.people.get(id);
    return p
      ? {
        name: p.name,
        living: p.living,
        visibility: p.shareable === null
          ? undefined
          : p.shareable
          ? "shareable"
          : "private",
      }
      : null;
  };
  const hidden = new Map<string, Hidden>();
  if (audience === "public") {
    for (const person of people) {
      const ids = idsOf(family, person);
      const full = ids.map((id) => profiles.get(id));
      // The flags in the tree and the saved ones must both allow it.
      const flags = ids.map((id) => {
        const known = summary(id);
        return known && { ...known, events: profiles.get(id)?.events };
      });
      const names = ids.flatMap((id) => [
        id,
        ...[profiles.get(id), family.people.get(id)].flatMap((p) =>
          p ? [p.name, ...p.variants ?? []] : []
        ),
      ]);
      const why = whyHidden(full, now) ?? whyHidden(flags, now);
      if (why) hidden.set(person, { names, why });
    }
    // "Mother of Ann Example" is a name that says who her daughter is.
    const named = revealer([...hidden.values()]);
    for (const person of people) {
      const name = profiles.get(person)?.name ?? "";
      if (hidden.has(person) || !named(name)) continue;
      if (/\b(of|wife|husband|widow|son|daughter|child|mother|father)\b/i.test(name)) {
        hidden.set(person, { names: [person, name], why: "unclear" });
      }
    }
    for (const { why } of hidden.values()) leftOut[why]++;
  }

  const kept = people.filter((p) => !hidden.has(p));
  // IDs are made from names, sometimes of more than one person.
  const publicIds = new Map(kept.map((p, i) => [p, `P${i + 1}`]));
  const idFor = (person: string) =>
    audience === "public" ? publicIds.get(person) ?? null : person;
  const reveals = audience === "public"
    ? revealer([...hidden.values()])
    : () => false;
  const clean = (text = "") => reveals(text) ? "" : text;

  const links: Link[] = [];
  const cited = new Set<string>();
  for (const claim of family.claims.values()) {
    if (claim.kind !== "father" && claim.kind !== "mother") continue;
    if (!claim.object || claim.status === "set_aside") continue;
    const child = idFor(family.idOf(claim.subject));
    const parent = idFor(family.idOf(claim.object));
    if (!child || !parent) continue;
    links.push({
      child,
      parent,
      role: claim.kind,
      state: STATE_WORDS[linkState(claim)],
      note: linkNote(claim),
      // A claim's name and reasons can hold anybody's name.
      ...audience === "family"
        ? {
          claim: claim.claim,
          why: claim.why,
          supports: claim.supports,
          contradicts: claim.contradicts,
        }
        : {},
    });
  }

  const shared = new Map(view.records.filter((r) =>
    audience === "family" ||
    r.shareable === true && !reveals(`${r.title} ${r.record}`)
  ).map((r, i) => [r.record, audience === "public" ? `R${i + 1}` : r.record]));

  const rows = kept.map((person): Row => {
    const known = family.people.get(person);
    const saved = idsOf(family, person).flatMap((id) => profiles.get(id) ?? []);
    const profile = profiles.get(person);
    const places = family.whereIs.get(person) ?? [];
    const events = saved.flatMap((p) => p.events ?? []).map((e): Event => {
      const record = e.record && shared.get(e.record);
      if (record) cited.add(e.record!);
      return Object.fromEntries(
        Object.entries({
          type: clean(e.type),
          date: clean(e.date),
          place: clean(e.place),
          note: clean(e.note),
          record,
        }).filter(([, value]) => value),
      ) as Event;
    }).filter((e) => e.type);
    const id = idFor(person)!;
    const deadEnd = family.deadEnds.get(person);
    return {
      id,
      name: profile?.name ?? known?.name ?? person,
      otherNames: [
        ...new Set(saved.flatMap((p) => [p.name, ...p.variants ?? []])),
      ].filter((n) => n !== profile?.name && !reveals(n)),
      sex: profile?.sex ?? "unknown",
      ...audience === "family"
        ? { living: known?.living, shareable: known?.shareable }
        : {},
      numbers: [...new Set(places.map((p) => p.number))],
      generation: places[0]?.generation ?? null,
      relation: places[0] ? relationOf(places[0].number) : "",
      link: places[0]?.state ? STATE_WORDS[places[0].state] : "",
      events,
      story: clean(saved.map((p) => p.story).filter(Boolean).join("\n\n")),
      children: links.filter((l) => l.parent === id).map((l) => l.child),
      parents: links.filter((l) => l.child === id).map((l) => l.parent),
      ...audience === "family" && deadEnd
        ? {
          evidenceNeeded:
            `No ${deadEnd.missing.join(" or ")} suggested. ${deadEnd.why}`,
        }
        : {},
    };
  });

  const records = view.records.filter((r) =>
    shared.has(r.record) && (audience === "family" || cited.has(r.record))
  ).map((r): Source => ({
    id: shared.get(r.record)!,
    title: r.title,
    form: r.form,
    date: clean(r.date) || undefined,
    ...audience === "family"
      ? { problem: r.problem, shareable: r.shareable }
      : {},
  }));

  const tree: Tree = {
    version: audience,
    generatedAt: now.toISOString(),
    treeBuiltAt: view.at,
    people: rows,
    links,
    records,
  };
  return {
    tree,
    leftOut,
    json: `${JSON.stringify(tree, null, 2)}\n`,
    csv: toCsv(rows, audience),
  };
}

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
  ["Living", (r) => r.living === null ? "not said" : r.living ? "yes" : "no"],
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
