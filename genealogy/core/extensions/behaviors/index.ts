import { z } from "npm:zod@4";
import { readDate } from "../../../_shared/domain/dates.ts";
import { rawOf } from "../../../_shared/domain/raw.ts";
import { type File, identities, loadFile } from "../../../_shared/file.ts";
import { couldBeSameName, nameWords } from "../../../_shared/names.ts";
import {
  all,
  type Context,
  type JsonValue,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  one,
} from "../../../_shared/runtime.ts";

const Source = z.object({
  record: z.string(),
  title: z.string(),
  date: z.string(),
  place: z.string(),
  repository: z.string(),
  locator: z.string(),
  url: z.string(),
  visibility: z.string(),
  problem: z.string().nullable().describe(
    "What still has to happen before the record can be relied on",
  ),
});
const Enslaved = z.object({
  people: z.number(),
  records: z.array(Source.extend({
    people: z.array(z.object({
      id: z.string(),
      name: z.string().describe("As written"),
      details: z.string().describe("Age, price, family, who received them"),
      heldBy: z.string().describe("Empty when the record doesn't settle it"),
      heldByFrom: z.enum(["stated", "role", ""]).describe(
        "stated: saved with the name. role: the record's one testator, owner or seller",
      ),
    })),
  })),
  at: z.string(),
});
type Enslaved = z.infer<typeof Enslaved>;

const Seen = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  details: z.string(),
  record: z.string(),
  date: z.string(),
  place: z.string(),
});
type Seen = z.infer<typeof Seen>;
const Overlap = z.object({
  about: z.string().nullable(),
  people: z.array(z.object({
    names: z.array(z.string()).describe("Every spelling, as written"),
    counties: z.array(z.string()).describe(
      "Where more than one record puts them",
    ),
    years: z.string(),
    seen: z.array(Seen),
  })).describe("Names that could be one person, in two or more records"),
  surnames: z.array(z.object({
    surname: z.string(),
    seen: z.array(Seen),
  })),
  counties: z.array(z.object({
    county: z.string(),
    records: z.array(z.object({ record: z.string(), date: z.string() })),
  })),
  leftOut: z.array(z.string()).describe(
    "Names taken to be the people we research, so not compared",
  ),
  at: z.string(),
});
type Overlap = z.infer<typeof Overlap>;

const About = z.object({
  about: z.string().optional().describe(
    "Only names that turn up in this person's records, such as ann-example",
  ),
});

const ENSLAVED = /\b(enslaved|slave|freed(man|woman|person)?)\b/i;
const SLAVE_HOLDER = /slave ?(holder|owner|trader)/i;
const ENSLAVER = /\benslaver\b/i;
const isEnslaver = (role: string) =>
  ENSLAVER.test(role) || SLAVE_HOLDER.test(role);
const isEnslaved = (role: string) =>
  ENSLAVED.test(role) && !SLAVE_HOLDER.test(role);
const HOLDER = /\b(testator|owner|seller|grantor|mortgagor|decedent)\b/i;

const text = (value: JsonValue | undefined) => String(value ?? "");
function heldByFrom(stated: string, byRole: string): "stated" | "role" | "" {
  if (stated) return "stated";
  if (byRole) return "role";
  return "";
}
/** Never list anyone living, whatever else the record says. */
const namesIn = (file: File, record: string) =>
  all(file.recordData.get(record), "name").filter((n) => !n.living)
    .sort((a, b) =>
      String(a.id ?? "").localeCompare(String(b.id ?? ""), "en", {
        numeric: true,
      })
    );
const byDate = (a: { date: string }, b: { date: string }) => {
  const sort = ({ date }: { date: string }) => readDate(date)?.sort ?? "9999";
  return sort(a).localeCompare(sort(b));
};

/** Build the index of every enslaved person named in saved records. */
export function enslavedPeople(file: File, at: string): Enslaved {
  const records = [...file.recordData].flatMap(([record, data]) => {
    const names = namesIn(file, record);
    const people = names.filter((n) => isEnslaved(text(n.role)));
    if (people.length === 0) return [];
    const others = names.filter((n) => !isEnslaved(text(n.role)));
    const enslavers = others.filter((n) => isEnslaver(text(n.role)));
    const likely = enslavers.length > 0
      ? enslavers
      : others.filter((n) => HOLDER.test(text(n.role)));
    const byRole = likely.length === 1 ? text(likely[0].name) : "";
    const c = one(data, "citation");
    return [{
      record,
      title: text(c?.title ?? record),
      date: rawOf(c?.date),
      place: rawOf(c?.place),
      repository: text(c?.repository),
      locator: text(c?.locator),
      url: text(c?.url),
      visibility: text(c?.visibility ?? "private"),
      problem: c ? file.records.get(record)?.problem ?? null : "not cited.",
      people: people.map((n) => {
        const stated = text(n.heldBy);
        return {
          id: text(n.id),
          name: text(n.name),
          details: text(n.details),
          heldBy: stated || byRole,
          heldByFrom: heldByFrom(stated, byRole),
        };
      }),
    }];
  }).sort(byDate);
  return {
    people: records.reduce((sum, r) => sum + r.people.length, 0),
    records,
    at,
  };
}

const cell = (value: string) =>
  value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim() || "–";
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows.map((r) => r.map(cell))]
    .map((r) => `| ${r.join(" | ")} |`);
const count = (n: number, singular: string, many: string) =>
  `${n} ${n === 1 ? singular : many}`;

/** Render the enslaved-people index as a Markdown page. */
export function enslavedPage(index: Enslaved): string {
  const lines = [
    "# Enslaved people named in our records",
    "",
    `${count(index.people, "entry", "entries")} in ${
      count(index.records.length, "record", "records")
    }. Names are spelled as written. One person can appear in more than one record.`,
  ];
  for (const r of index.records) {
    lines.push(
      "",
      `## ${r.url ? `[${r.title}](${r.url})` : r.title}`,
      "",
      [r.date, r.place, r.repository, r.locator, `\`${r.record}\``]
        .filter(Boolean).join(" · "),
      "",
    );
    if (r.problem) lines.push(`**Not settled:** this record ${r.problem}`, "");
    lines.push(...table(
      ["Name", "Held by", "Details", "ID"],
      r.people.map((p) => [
        p.name,
        p.heldBy
          ? `${p.heldBy}${p.heldByFrom === "role" ? " (from their role)" : ""}`
          : "not recorded",
        p.details,
        p.id,
      ]),
    ));
  }
  return lines.join("\n") + "\n";
}

/** "Xenia, Greene County, Ohio" is in Greene County, Ohio. */
function countyOf(place: string): string | null {
  const parts = place.split(",").map((p) => p.trim());
  const i = parts.findIndex((p) => /\b(county|parish)\b/i.test(p));
  return i < 0 ? null : parts.slice(i, i + 2).join(", ");
}

const distinct = <T>(items: T[]) => [...new Set(items)];
const variantsOf = (value: JsonValue | undefined): string[] =>
  Array.isArray(value) ? value.map(String) : [];

function formatYearSpan(dates: string[]): string {
  const years = dates.flatMap((d) => /\d{4}/.exec(d) ?? []);
  if (years.length === 0) return "";
  const first = years.reduce((min, y) => (y < min ? y : min));
  const last = years.reduce((max, y) => (y > max ? y : max));
  return first === last ? first : `${first} to ${last}`;
}

/** Build the cross-record index of shared witnesses, neighbors, surnames, and counties. */
export function sharedNames(
  file: File,
  about: string | null,
  at: string,
): Overlap {
  if (about && !file.people.has(about)) {
    throw new Error(`Nobody on file is called ${about}.`);
  }
  const root = identities(file.claims);
  const open = file.claims.filter((c) => c.status !== "set_aside");
  const tied = new Map(
    open.filter((c) => c.statement.kind === "is")
      .map((c) => [c.statement.subject, root(c.statement.object!)]),
  );
  // Said to be someone else, so worth comparing whatever they are called.
  const notOurs = new Set(
    open.filter((c) => c.statement.kind === "is_not")
      .map((c) => c.statement.subject),
  );
  const ours = [...file.people.values()].flatMap((data) => {
    const p = one(data, "profile");
    return p ? [text(p.name), ...variantsOf(p.variants)] : [];
  });

  // A transcript and its original are one record, however often it is copied.
  const original = (record: string, visited: string[] = []): string => {
    const from = one(file.recordData.get(record), "citation")?.copyOf;
    return from && !visited.includes(record)
      ? original(String(from), [...visited, record])
      : record;
  };
  const documents = (seen: { record: string }[]) =>
    distinct(seen.map((s) => original(s.record)));

  const leftOut: string[] = [];
  const seen: Seen[] = [];
  for (const [record, data] of file.recordData) {
    const citation = one(data, "citation");
    for (const n of namesIn(file, record)) {
      if (isEnslaved(text(n.role))) continue;
      const id = text(n.id);
      const name = text(n.name);
      const sounds = !notOurs.has(id) &&
        ours.some((o) => couldBeSameName(o, name));
      if (tied.has(id) || sounds) {
        leftOut.push(`${name} (${id})`);
        continue;
      }
      seen.push({
        id,
        name,
        role: text(n.role),
        details: text(n.details),
        record,
        date: rawOf(citation?.date),
        place: rawOf(citation?.place),
      });
    }
  }
  seen.sort(byDate);

  const recordsForPerson = (person: string): Set<string> => {
    const target = root(person);
    return new Set([
      ...[...tied].filter(([, owner]) => owner === target)
        .map(([id]) => original(id.split("#")[0])),
      ...open.filter(({ statement: s }) =>
        [s.subject, s.object ?? ""].some((id) => root(id) === target)
      ).flatMap((c) => c.evidence.map((e) => original(e.record))),
    ]);
  };
  const theirs = about === null ? null : recordsForPerson(about);
  const shared = (group: Seen[]) => {
    const found = documents(group);
    return found.length > 1 &&
      (!theirs || found.some((record) => theirs.has(record)));
  };

  // A name joins every group it fits, but only if it fits everyone in it.
  // Otherwise James Martin would make James B. and James C. the same man.
  const groups: Seen[][] = [];
  const longestFirst = seen.toSorted((a, b) =>
    nameWords(b.name).length - nameWords(a.name).length
  );
  for (const entry of longestFirst) {
    const fits = groups.filter((g) =>
      g.every((other) => couldBeSameName(other.name, entry.name))
    );
    if (fits.length === 0) groups.push([entry]);
    for (const g of fits) g.push(entry);
  }

  const ourWords = new Set(ours.flatMap((name) => nameWords(name).slice(-1)));
  const written = seen.map((s) => nameWords(s.name)).filter((w) =>
    w.length > 1
  );
  const times = (word: string, index: number) =>
    written.filter((w) => w.at(index) === word).length;
  // A census writes the surname first, so a last word may be a first name.
  // A surname comes last more often than it comes first.
  const surnames = distinct(written.map((w) => w.at(-1)!)).filter((s) =>
    s.length > 2 && !ourWords.has(s) && times(s, -1) > times(s, 0)
  );

  const byCounty = new Map<string, { record: string; date: string }[]>();
  for (const [record, data] of file.recordData) {
    const c = one(data, "citation");
    const county = countyOf(rawOf(c?.place));
    if (!county || original(record) !== record) continue;
    if (theirs && !theirs.has(record)) continue;
    const list = byCounty.get(county) ?? [];
    byCounty.set(county, [...list, { record, date: rawOf(c?.date) }]);
  }

  const most = (a: { seen: Seen[] }, b: { seen: Seen[] }) =>
    documents(b.seen).length - documents(a.seen).length;
  return {
    about,
    people: groups.filter(shared).map((group) => {
      const sorted = group.toSorted(byDate);
      const inCounty = (county: string) =>
        sorted.filter((s) => countyOf(s.place) === county);
      const counties = distinct(
        sorted.map((s) => countyOf(s.place)).filter((c): c is string =>
          c !== null
        ),
      ).filter((c) => documents(inCounty(c)).length > 1);
      return {
        names: distinct(sorted.map((s) => s.name)),
        counties,
        years: formatYearSpan(sorted.map((s) => s.date)),
        seen: sorted,
      };
    }).sort(most),
    surnames: surnames.map((surname) => ({
      surname: surname[0].toUpperCase() + surname.slice(1),
      seen: seen.filter((s) => {
        const words = nameWords(s.name);
        return words.length > 1 &&
          (words.at(-1) === surname || words[0] === surname);
      }),
    })).filter((s) => shared(s.seen)).sort(most),
    counties: [...byCounty].filter(([, records]) => records.length > 1)
      .map(([county, records]) => ({ county, records: records.sort(byDate) }))
      .sort((a, b) => b.records.length - a.records.length),
    leftOut,
    at,
  };
}

/** Render the shared-names index as a Markdown page. */
export function sharedPage(overlap: Overlap): string {
  const rows = (seen: Seen[]) =>
    table(
      ["Name", "Role", "Date", "Place", "ID"],
      seen.map((s) => [s.name, s.role, s.date, s.place, s.id]),
    );
  const lines = [
    `# Names that turn up in more than one record${
      overlap.about ? `, around ${overlap.about}` : ""
    }`,
    "",
    "Clues only. The same name is not proof of the same person.",
    "",
    "## Possibly the same person",
  ];
  if (overlap.people.length === 0) lines.push("", "None yet.");
  for (const p of overlap.people) {
    const where = [p.years, ...p.counties].filter(Boolean).join(" · ");
    lines.push("", `### ${p.names.join(" / ")}`, "");
    if (where) lines.push(where, "");
    lines.push(...rows(p.seen));
  }
  lines.push("", "## Shared surnames");
  if (overlap.surnames.length === 0) lines.push("", "None yet.");
  for (const s of overlap.surnames) {
    lines.push("", `### ${s.surname}`, "", ...rows(s.seen));
  }
  lines.push("", "## Counties in more than one record", "");
  if (overlap.counties.length === 0) lines.push("None yet.");
  for (const c of overlap.counties) {
    lines.push(
      `- **${c.county}:** ${
        c.records.map((r) => `${r.record}${r.date ? ` (${r.date})` : ""}`)
          .join(", ")
      }`,
    );
  }
  if (overlap.leftOut.length > 0) {
    lines.push(
      "",
      "## Not compared",
      "",
      "Taken to be people we research, by a claim or by name. A different person with the same name would be missed here.",
      "",
      ...overlap.leftOut.map((n) => `- ${n}`),
    );
  }
  return lines.join("\n") + "\n";
}

const page = {
  contentType: "text/markdown",
  lifetime: "infinite" as const,
  garbageCollection: 3,
};

/** Behavior definition for cross-record indexes of enslaved people and shared names. */
export const behavior = {
  type: "@josh/genealogy/index",
  version: "2026.12.24.1",
  description:
    'Lists drawn from every record: enslaved people, and names that keep turning up. Make one, called "index".',
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.24.1",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    enslaved: {
      description: "Every enslaved person named in a record",
      schema: Enslaved,
      ...KEEP_EVERYTHING,
    },
    shared: {
      description: "Witnesses, neighbors and others found in several records",
      schema: Overlap,
      ...KEEP_EVERYTHING,
    },
  },
  files: {
    enslavedPage: { description: "Enslaved people, to read", ...page },
    sharedPage: { description: "Shared names, to read", ...page },
  },
  methods: {
    enslaved_people: {
      kind: "update",
      description:
        "List every enslaved person our records name, by record, with who held them",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const index = enslavedPeople(await loadFile(context), now());
        return {
          dataHandles: [
            await context.writeResource("enslaved", "enslaved", index),
            await context.createFileWriter("enslavedPage", "enslaved-page")
              .writeText(enslavedPage(index)),
          ],
        };
      },
    },
    shared_names: {
      kind: "update",
      description:
        "Find witnesses, sureties, neighbors and surnames that recur across records, and shared counties",
      arguments: About,
      execute: async (args: z.infer<typeof About>, context: Context) => {
        const about = args.about ?? null;
        const overlap = sharedNames(await loadFile(context), about, now());
        const name = about ? `shared-${about}` : "shared";
        return {
          dataHandles: [
            await context.writeResource("shared", name, overlap),
            await context.createFileWriter("sharedPage", `${name}-page`)
              .writeText(sharedPage(overlap)),
          ],
        };
      },
    },
  },
};
