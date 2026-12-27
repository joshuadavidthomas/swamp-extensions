import { expect, test } from "bun:test";
import { type Profile, readProfile } from "../data/stored.ts";
import type { View, ViewRecord } from "../data/view.ts";
import { APPROVED, link, person, viewOf } from "../testing.ts";
import { buildExport } from "./export.ts";
import { revealer, whyHidden } from "./privacy.ts";

const NOW = new Date("2026-06-01T00:00:00Z");
/** Read as the app does. Most of these are in the shape events used to have. */
type Saved = Omit<Partial<Profile>, "events"> & { events?: unknown };
const profile = (name: string, over: Saved = {}): Profile =>
  readProfile([{
    name: "profile",
    modelName: name,
    specName: "profile",
    content: {
      name,
      variants: [],
      sex: "unknown",
      living: false,
      visibility: "shareable",
      events: [{ type: "death", date: "1880" }],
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

test("anyone who might be living, or isn't clearly shareable, stays out", () => {
  const why = (over: Saved) => whyHidden([profile("A B", over)], NOW);
  expect(why({})).toBe(null);
  expect(why({ living: true })).toBe("living");
  expect(why({ visibility: "private" })).toBe("private");
  // Even if someone also put down a death.
  expect(why({ living: true, visibility: "shareable" })).toBe("living");
  for (
    const over of [
      { living: undefined },
      { living: null },
      { living: "no" },
      { visibility: undefined },
      { visibility: "public" },
      { events: [] },
      { events: undefined },
      // "Not living" is what the flag says when nobody thought about it.
      { events: [{ type: "birth", date: "1950" }] },
      { events: [{ type: "birth", date: "1917" }] },
      { events: [{ type: "birth", date: "between 1890 and 1930" }] },
      { events: [{ type: "birth", date: "12/4/50" }] },
      { events: [{ type: "birth", date: "1950" }, {
        type: "grandfather's will",
        date: "1850",
      }] },
      { events: [{ type: "death" }] },
      // The words don't say it, but what they stand for does.
      { events: [{
        type: "birth",
        date: { raw: "that May", kind: "exact", start: { year: 1950, month: 5 } },
      }, { type: "other", date: "1850" }] },
    ] as Saved[]
  ) expect(why(over)).toBe("unclear");
  for (
    const over of [
      { events: [{ type: "birth", date: "about 1840" }] },
      { events: [{ type: "marriage", date: "1862-05-01" }] },
      { events: [{ type: "birth", date: "1950" }, {
        type: "Death",
        place: "Ohio",
      }] },
      { events: [{
        type: "birth",
        date: { raw: "about 1840", kind: "about", start: { year: 1840 } },
      }] },
    ] as Saved[]
  ) expect(why(over)).toBe(null);
  expect(whyHidden([], NOW)).toBe("unclear");
  expect(whyHidden([profile("A B"), undefined], NOW)).toBe("unclear");
  // On file twice: the stricter one counts.
  expect(whyHidden([profile("A B"), profile("A B", { living: true })], NOW))
    .toBe("living");
});

test("texts that give someone away", () => {
  const reveals = revealer([
    { names: ["Ann May Example", "Annie Sample"], why: "living" },
    { names: ["Josiah Drumm"], why: "private" },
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
      "obituary-josiah-drumm-1950",
    ]
  ) expect([text, reveals(text)]).toEqual([text, true]);
  for (
    const text of [
      "Josiah kept a mill",
      "The Drumm place on the creek",
      "Hannah Example",
      "",
      "100%",
    ]
  ) expect([text, reveals(text)]).toEqual([text, false]);
});

type FamilyFixture = { view: View; profiles: Map<string, Profile> };

/** A family with something to hide everywhere text can go. */
function family(): FamilyFixture {
  const profiles = new Map<string, Profile>([
    ["robin-secretto", profile("Robin Secretto", { living: true })],
    ["pat-hushwell", profile("Pat Hushwell", { visibility: "private" })],
    ["lee-maybe", profile("Lee Maybe", { events: [] })],
    ["no-flags", { name: "Flagless Quietly", events: [] }],
    ["abel-marlowe", profile("Abel Marlowe", {
      variants: ["Abe Marlow", "Grandpa of Robin Secretto"],
      story: "Remembered by his grandson Robin.",
      events: [
        { type: "birth", date: "1801", place: "Elder County", record: "bible" },
        {
          type: "residence",
          date: "1850",
          place: "with Pat Hushwell",
          note: "Lee showed us the house",
          record: "secret",
        },
        { type: "death", date: "1880", record: "obituary-robin-secretto" },
      ],
    })],
    ["ruth-marlowe", profile("Ruth Marlowe", {
      story: "She kept bees.",
      events: [{ type: "death", date: "1890", record: "flagless" }],
    })],
    ["mother-of-pat", profile("Mother of Pat Hushwell")],
    ["ruth-again", profile("Ruth Tarrant", { visibility: "private" })],
    ["eben-marlowe", profile("Eben Marlowe")],
  ]);
  const summary = (id: string, over = {}) =>
    person(id, { name: profiles.get(id)!.name, ...over });
  const view = viewOf(
    "robin-secretto",
    [
      summary("robin-secretto", { living: true, shareable: false }),
      summary("pat-hushwell", { shareable: false }),
      summary("lee-maybe"),
      summary("no-flags", { living: null, shareable: null }),
      summary("abel-marlowe"),
      summary("ruth-marlowe"),
      summary("mother-of-pat"),
      summary("ruth-again", { sameAs: "eben-marlowe" }),
      summary("eben-marlowe"),
      person("not-on-file"),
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

test("the public version gives nobody away", () => {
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
      ..."robin secretto pat hushwell lee maybe flagless quietly".split(" "),
      ..."tarrant eben not-on-file obituary unused census stone".split(" "),
      "mother of",
      "ask robin",
      "private",
      "living",
      "shareable",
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
  expect(leftOut).toEqual({ living: 1, private: 2, unclear: 1 });
});

test("a flag that differs between the tree and the profile counts against them", () => {
  const { view, profiles } = family();
  profiles.set("ruth-marlowe", profile("Ruth Marlowe", { living: true }));
  view.people.find((p) => p.id === "abel-marlowe")!.shareable = false;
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
  expect(tree.people[0].living).toBe(true);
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
  const living = { living: true, visibility: "private" };
  const all: [string, string, Saved?][] = [
    ["ada", "Ada Quillfeather", living],
    ["ben", "Ben Osgood", living],
    // Marked shareable by mistake.
    ["una", "Una Quillfeather", { living: true }],
    ["cal", "Cal Osgood", living],
    ["hugh", "Hugh Quillfeather", {
      story: "His daughter Una kept the mill books.",
      events: [
        { type: "birth", date: "1840", place: "Tarn", record: "tarn-book" },
        { type: "census", date: "1850", record: "una-quillfeather-letters" },
        { type: "gift", date: "1860", note: "From Zed Late" },
        { type: "death", date: "1890", note: "Ben was told by Ada" },
      ],
    }],
    ["olive", "Olive Osgood", {
      events: [{ type: "death", date: "1880", record: "olive-stone" }],
    }],
  ];
  const view = viewOf(
    "ada",
    all.map(([id, name, over]) =>
      person(id, {
        name,
        living: over?.living === true,
        shareable: over?.visibility !== "private",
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
        ...hughs ? ["osgood", "olive"] : ["quillfeather", "hugh", "tarn"],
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
    expect(leftOut).toEqual({
      living: rootLives ? 1 : 0,
      private: 0,
      unclear: 0,
    });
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
  profiles.set("hugh-2", profile("Hugh Quillfeather", { living: true }));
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
        date: "1830",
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
