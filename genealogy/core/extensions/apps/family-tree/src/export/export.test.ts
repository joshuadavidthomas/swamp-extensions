import { expect, test } from "bun:test";
import { type Profile, readProfile } from "../data/stored.ts";
import type { View, ViewRecord } from "../data/view.ts";
import { APPROVED, link, person, viewOf } from "../testing.ts";
import { buildExport } from "./export.ts";
import { revealer, whyHidden } from "./privacy.ts";

const NOW = new Date("2026-06-01T00:00:00Z");
const year = (n: number) => ({
  raw: String(n),
  kind: "exact",
  sort: String(n),
  start: { year: n },
});
const place = (raw: string) => ({ raw, parts: [raw] });
/** Read as the app does from canonical stored profile data. */
type Saved = Omit<Partial<Profile>, "events"> & {
  visibility?: unknown;
  events?: unknown;
};
const profile = (name: string, over: Saved = {}): Profile =>
  readProfile([{
    name: "profile",
    modelName: name,
    specName: "profile",
    content: {
      name,
      variants: [],
      sex: "unknown",
      status: "deceased",
      events: [{ type: "death", date: year(1880), records: [], participants: [] }],
      story: "",
      ...over,
    },
  }])!;
const record = (id: string, over: Partial<ViewRecord> = {}): ViewRecord => ({
  record: id,
  title: id,
  form: "image",
  shareable: true,
  problem: null,
  scans: [],
  ...over,
});

test("living people stay out of public exports, and deceased people are trusted", () => {
  const why = (over: Saved) => whyHidden([profile("A B", over)]);
  expect(why({})).toBe(null);
  expect(why({ status: "living" })).toBe("living");
  // Deceased is trusted even without dates or recent birth years.
  expect(why({ status: "deceased", events: [] })).toBe(null);
  expect(
    why({
      status: "deceased",
      events: [{ type: "birth", date: year(1950), records: [], participants: [] }],
    }),
  ).toBe(null);
  // Missing status fails safe to living.
  expect(why({ status: undefined })).toBe("living");
  expect(whyHidden([])).toBe("living");
  expect(whyHidden([profile("A B"), undefined])).toBe("living");
  // On file twice: living wins.
  expect(whyHidden([profile("A B"), profile("A B", { status: "living" })]))
    .toBe("living");
});

test("texts that give someone living away", () => {
  const reveals = revealer([
    { names: ["Ann May Example", "Annie Sample"], why: "living" },
    { names: ["Josiah Drumm"], why: "living" },
  ]);
  for (
    const text of [
      "Told by Ann Example in 1990",
      "EXAMPLE, Ann M.",
      "his granddaughter Annie kept it",
      "Annie's wedding",
      "https://example.org/people/ann-example",
      "https://example.org/people/AnnExample",
      "https://example.org/people/ann%20example",
      "Josiah B. Drumm",
      "Josiah kept a mill",
      "obituary-josiah-drumm-1950",
    ]
  ) expect([text, reveals(text)]).toEqual([text, true]);
  for (
    const text of [
      "The Drumm place on the creek",
      "Hannah Example",
      "",
      "100%",
    ]
  ) expect([text, reveals(text)]).toEqual([text, false]);
});

type FamilyFixture = { view: View; profiles: Map<string, Profile> };

/** A family with living people to keep out of public exports. */
function family(): FamilyFixture {
  const profiles = new Map<string, Profile>([
    ["robin-secretto", profile("Robin Secretto", { status: "living" })],
    ["pat-hushwell", profile("Pat Hushwell", { status: "living" })],
    ["lee-maybe", profile("Lee Maybe", { status: "living", events: [] })],
    ["abel-marlowe", profile("Abel Marlowe", {
      variants: ["Abe Marlow", "Grandpa of Robin Secretto"],
      story: "Remembered by his grandson Robin.",
      events: [
        {
          type: "birth",
          date: year(1801),
          place: place("Elder County"),
          records: ["bible"],
          participants: [],
        },
        {
          type: "residence",
          date: year(1850),
          place: place("with Pat Hushwell"),
          note: "Lee showed us the house",
          records: ["secret"],
          participants: [],
        },
        {
          type: "death",
          date: year(1880),
          records: ["obituary-robin-secretto"],
          participants: [],
        },
      ],
    })],
    ["ruth-marlowe", profile("Ruth Marlowe", {
      story: "She kept bees.",
      events: [
        { type: "death", date: year(1890), records: ["flagless"], participants: [] },
      ],
    })],
    ["mother-of-pat", profile("Mother of Pat Hushwell")],
    ["ruth-again", profile("Ruth Tarrant", { status: "living" })],
    ["eben-marlowe", profile("Eben Marlowe")],
  ]);
  const summary = (id: string, over = {}) =>
    person(id, { name: profiles.get(id)!.name, ...over });
  const view = viewOf(
    "robin-secretto",
    [
      summary("robin-secretto", { status: "living" }),
      summary("pat-hushwell", { status: "living" }),
      summary("lee-maybe", { status: "living" }),
      summary("abel-marlowe"),
      summary("ruth-marlowe"),
      summary("mother-of-pat"),
      summary("ruth-again", { sameAs: "eben-marlowe", status: "living" }),
      summary("eben-marlowe"),
      person("not-on-file", { status: null }),
    ],
    [
      link("robin-secretto", "father", "pat-hushwell", APPROVED),
      link("pat-hushwell", "father", "abel-marlowe", {
        ...APPROVED,
        why: ["Robin said so"],
      }),
      link("abel-marlowe", "mother", "ruth-marlowe", {
        status: "ready",
        confidence: "probable",
        claim: "ruth-for-robin-secretto",
        why: ["Robin asked for this"],
        supports: ["obituary-robin-secretto"],
      }),
      link("abel-marlowe", "father", "lee-maybe"),
      link("ruth-marlowe", "father", "eben-marlowe"),
    ],
    {
      records: [
        record("bible", { title: "Family bible" }),
        record("secret", { title: "Census", shareable: false }),
        record("flagless", { title: "Stone", shareable: null }),
        record("obituary-robin-secretto", { title: "Obituary" }),
        record("unused", { title: "Nobody cites this" }),
      ],
      deadEnds: [{
        person: "ruth-marlowe",
        missing: ["father"],
        rank: "hot",
        why: "Ask Robin",
        questions: ["who-raised-robin-secretto"],
        investigating: false,
        lastTreeCheck: null,
        treeCheckDue: true,
      }],
    },
  );
  return { view, profiles };
}

test("the public version gives nobody living away", () => {
  const { view, profiles } = family();
  const { tree, json, csv, leftOut } = buildExport(
    view,
    profiles,
    "public",
    NOW,
  );
  expect(tree.people.map((p) => p.name)).toEqual([
    "Abel Marlowe",
    "Ruth Marlowe",
  ]);
  const whole = `${json}${csv}`.toLowerCase();
  for (
    const secret of [
      "robin",
      "secretto",
      "pat",
      "hushwell",
      "lee",
      "maybe",
      "tarrant",
      "eben",
      "not-on-file",
      "obituary",
      "unused",
      "census",
      "stone",
      "mother of",
      "ask robin",
      "living",
    ]
  ) expect([secret, whole.includes(secret)]).toEqual([secret, false]);
  const [abel, ruth] = tree.people;
  // What is safe stays.
  expect(abel.otherNames).toEqual(["Abe Marlow"]);
  expect(abel.story).toBe("");
  expect(ruth.story).toBe("She kept bees.");
  expect(abel.events).toEqual([
    { type: "birth", date: "1801", place: "Elder County", records: ["R1"] },
    { type: "residence", date: "1850" },
    { type: "death", date: "1880" },
  ]);
  expect(tree.records.map((r) => r.title)).toEqual(["Family bible"]);
  expect(tree.links).toEqual([{
    child: abel.id,
    parent: ruth.id,
    role: "mother",
    state: "probable, not settled",
    note: "waiting for review",
  }]);
  expect([abel.children, abel.parents]).toEqual([[], [ruth.id]]);
  expect(leftOut).toEqual({ living: 4 });
});

test("a status that differs between the tree and the profile counts as living", () => {
  const { view, profiles } = family();
  profiles.set("ruth-marlowe", profile("Ruth Marlowe", { status: "living" }));
  view.people.find((p) => p.id === "abel-marlowe")!.status = "living";
  expect(buildExport(view, profiles, "public", NOW).tree.people).toEqual([]);
  // Nothing loaded means nothing is known.
  expect(buildExport(family().view, new Map(), "public", NOW).tree.people)
    .toEqual([]);
});

test("the family version has everything about the line, and nobody else", () => {
  const { view, profiles } = family();
  const { tree, csv, names } = buildExport(view, profiles, "family", NOW);
  expect(tree.people.map((p) => p.id)).toEqual([
    "robin-secretto",
    "pat-hushwell",
    "abel-marlowe",
    "lee-maybe",
    "ruth-marlowe",
    "eben-marlowe",
  ]);
  expect(tree.people[0].status).toBe("living");
  const abel = tree.people.find((p) => p.id === "abel-marlowe")!;
  expect(abel.story).toBe("Remembered by his grandson Robin.");
  expect([abel.numbers, abel.children, abel.link])
    .toEqual([["4"], ["pat-hushwell"], "approved by the owner"]);
  // One is cited by nobody.
  expect(tree.records.length).toBe(4);
  expect(csv.split("\r\n")[0]).toContain("Evidence needed");
  expect(csv).toContain("No father suggested. Ask Robin");
  expect(names).toEqual({
    json: "tree-of-robin-secretto.json",
    csv: "ancestors-of-robin-secretto.csv",
  });
});

/** Two people who married, each with a line, and each with a sibling. */
function couple(): FamilyFixture {
  const living: Saved = { status: "living" };
  const all: [string, string, Saved?][] = [
    ["ada", "Ada Quillfeather", living],
    ["ben", "Ben Osgood", living],
    ["una", "Una Quillfeather", living],
    ["cal", "Cal Osgood", living],
    ["hugh", "Hugh Quillfeather", {
      story: "His daughter Una kept the mill books.",
      events: [
        {
          type: "birth",
          date: year(1840),
          place: place("Tarn"),
          records: ["tarn-book"],
          participants: [],
        },
        {
          type: "census",
          date: year(1850),
          records: ["una-quillfeather-letters"],
          participants: [],
        },
        {
          type: "gift",
          date: year(1860),
          note: "From Zed Late",
          records: [],
          participants: [],
        },
        {
          type: "death",
          date: year(1890),
          note: "Ben was told by Ada",
          records: [],
          participants: [],
        },
      ],
    }],
    ["olive", "Olive Osgood", {
      events: [
        { type: "death", date: year(1880), records: ["olive-stone"], participants: [] },
      ],
    }],
  ];
  const view = viewOf(
    "ada",
    all.map(([id, name, over]) =>
      person(id, {
        name,
        status: over?.status === "living" ? "living" : "deceased",
      })
    ),
    [
      link("ada", "spouse", "ben", { why: ["Ben Osgood says so"] }),
      link("ada", "father", "hugh", APPROVED),
      link("una", "father", "hugh", {
        ...APPROVED,
        why: ["Una Quillfeather remembers"],
        supports: ["una-quillfeather-letters"],
      }),
      link("ben", "mother", "olive", { supports: ["olive-stone"] }),
      link("cal", "mother", "olive"),
    ],
    {
      probands: ["ada", "ben"],
      records: [
        record("tarn-book", { title: "Tarn parish book" }),
        record("una-quillfeather-letters", { title: "Letters" }),
        record("olive-stone", { title: "Osgood stone" }),
      ],
    },
  );
  return {
    view,
    profiles: new Map([
      ...all.map(([id, name, over]) => [id, profile(name, over)] as const),
      // Drafted after the tree was last built, so the view doesn't know them.
      ["zed", profile("Zed Late", living)] as const,
    ]),
  };
}

test("an export holds the line of whoever the tree starts from", () => {
  const { view, profiles } = couple();
  const made = (root?: string) =>
    buildExport(view, profiles, "family", NOW, root);
  const ids = (root?: string) => made(root).tree.people.map((p) => p.id);
  expect(ids()).toEqual(["ada", "hugh"]);
  expect(ids("ben")).toEqual(["ben", "olive"]);
  expect(ids("una")).toEqual(["una", "hugh"]);
  expect(ids("hugh")).toEqual(["hugh"]);
  const { tree, json, csv, names } = made("ben");
  expect(tree.links.map((l) => [l.child, l.parent])).toEqual([["ben", "olive"]]);
  expect(tree.records.map((r) => r.id)).toEqual(["olive-stone"]);
  expect(names.json).toBe("tree-of-ben-osgood.json");
  // Not his wife's line, and not his brother.
  for (const other of ["ada", "quillfeather", "una", "hugh", "tarn", "cal"]) {
    const found = `${json}${csv}`.toLowerCase().includes(other);
    expect([other, found]).toEqual([other, false]);
  }
});

test("a public copy names no living root, spouse or sibling, from any root", () => {
  const { view, profiles } = couple();
  for (const root of [undefined, "ada", "ben", "una", "cal", "hugh", "olive"]) {
    const { tree, json, csv, names, leftOut } = buildExport(
      view,
      profiles,
      "public",
      NOW,
      root,
    );
    const whole = [json, csv, names.json, names.csv].join().toLowerCase();
    const hughs = !["ben", "cal", "olive"].includes(root ?? "ada");
    for (
      const secret of [
        "ada",
        "ben",
        "una",
        "cal ",
        "cal-",
        "zed",
        "letters",
        ...(hughs ? ["osgood", "olive"] : ["quillfeather", "hugh", "tarn"]),
      ]
    ) {
      expect([root, secret, whole.includes(secret)])
        .toEqual([root, secret, false]);
    }
    expect(tree.people.map((p) => p.name))
      .toEqual([hughs ? "Hugh Quillfeather" : "Olive Osgood"]);
    expect(tree.links).toEqual([]);
    // Only the root was ever going to be in it.
    const rootLives = root !== "hugh" && root !== "olive";
    expect(leftOut).toEqual({ living: rootLives ? 1 : 0 });
  }
  const { tree } = buildExport(view, profiles, "public", NOW);
  expect(tree.people[0].story).toBe("");
  expect(tree.people[0].events).toEqual([
    { type: "birth", date: "1840", place: "Tarn", records: ["R1"] },
    { type: "census", date: "1850" },
    { type: "gift", date: "1860" },
    { type: "death", date: "1890" },
  ]);
});

test("a public file is named for someone who may be named", () => {
  const { view, profiles } = couple();
  const name = (root: string) =>
    buildExport(view, profiles, "public", NOW, root).names.json;
  expect(name("ada")).toBe(
    "tree-of-a-descendant-of-hugh-quillfeather-public.json",
  );
  expect(name("hugh")).toBe("tree-of-hugh-quillfeather-public.json");
  // A living namesake.
  view.people.push(person("hugh-2", { name: "Hugh Quillfeather" }));
  profiles.set("hugh-2", profile("Hugh Quillfeather", { status: "living" }));
  expect(name("ada")).toBe("tree-public.json");
  expect(name("hugh")).toBe("tree-public.json");
});

test("who else was at an event is only in the family's copy", () => {
  const { view, profiles } = family();
  profiles.set("abel-marlowe", profile("Abel Marlowe", {
    events: [
      { type: "death", date: { raw: "by 1880", kind: "before", sort: "1880" } },
      {
        type: "marriage",
        label: "Robin's wedding",
        date: year(1830),
        records: ["bible", "secret"],
        participants: [
          { person: "robin-secretto", role: "witness" },
          { nameRef: "bible#m2", role: "bride" },
        ],
      },
    ],
  }));
  const abel = (audience: "public" | "family") =>
    buildExport(view, profiles, audience, NOW).tree.people
      .find((p) => p.name === "Abel Marlowe")!.events;
  expect(abel("public")).toEqual([
    { type: "marriage", date: "1830", records: ["R1"] },
    { type: "death", date: "by 1880" },
  ]);
  expect(abel("family")[0]).toEqual({
    type: "marriage",
    label: "Robin's wedding",
    date: "1830",
    records: ["bible", "secret"],
    participants: [
      { person: "robin-secretto", role: "witness" },
      { nameRef: "bible#m2", role: "bride" },
    ],
  });
});

test("a record made private after the last tree build is excluded from public export", () => {
  const { view, profiles } = family();
  // View still marks "bible" as shareable, but live citations mark it private or omit it.
  const privatized = new Map<string, boolean>([["bible", false]]);
  expect(
    buildExport(view, profiles, "public", NOW, undefined, privatized).tree
      .records,
  ).toEqual([]);
  const missing = new Map<string, boolean>();
  expect(
    buildExport(view, profiles, "public", NOW, undefined, missing).tree.records,
  ).toEqual([]);
  // When live citations confirm shareable, it stays included.
  const confirmed = new Map<string, boolean>([["bible", true]]);
  expect(
    buildExport(view, profiles, "public", NOW, undefined, confirmed).tree
      .records.map((r) => r.title),
  ).toEqual(["Family bible"]);
});

test("a CSV cell can hold anything, and never runs as a formula", () => {
  const { csv } = buildExport(
    viewOf("a", [person("a")]),
    new Map([["a", profile('=HYPERLINK("x")', { story: 'one, "two"\nthree' })]]),
    "family",
    NOW,
  );
  expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  expect(csv).toContain('"one, ""two""\nthree"');
});
