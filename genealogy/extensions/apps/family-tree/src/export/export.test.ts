import { expect, test } from "bun:test";
import type { Profile } from "../data/stored.ts";
import type { View, ViewRecord } from "../data/view.ts";
import { APPROVED, link, person, viewOf } from "../testing.ts";
import { buildExport } from "./export.ts";
import { revealer, whyHidden } from "./privacy.ts";

const NOW = new Date("2026-06-01T00:00:00Z");
const profile = (name: string, over: Partial<Profile> = {}): Profile => ({
  name,
  variants: [],
  sex: "unknown",
  living: false,
  visibility: "shareable",
  events: [{ type: "death", date: "1880" }],
  story: "",
  ...over,
});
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
  const why = (over: Partial<Profile>) => whyHidden([profile("A B", over)], NOW);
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
    ] as Partial<Profile>[]
  ) expect(why(over)).toBe("unclear");
  for (
    const over of [
      { events: [{ type: "birth", date: "about 1840" }] },
      { events: [{ type: "marriage", date: "1862-05-01" }] },
      { events: [{ type: "birth", date: "1950" }, {
        type: "Death",
        place: "Ohio",
      }] },
    ] as Partial<Profile>[]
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

/** A family with something to hide everywhere text can go. */
function family(): { view: View; profiles: Map<string, Profile> } {
  const profiles = new Map<string, Profile>([
    ["robin-secretto", profile("Robin Secretto", { living: true })],
    ["pat-hushwell", profile("Pat Hushwell", { visibility: "private" })],
    ["lee-maybe", profile("Lee Maybe", { events: [] })],
    ["no-flags", { name: "Flagless Quietly" }],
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
    { type: "birth", date: "1801", place: "Elder County", record: "R1" },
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
  expect(leftOut).toEqual({ living: 1, private: 2, unclear: 4 });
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

test("the family version has everything", () => {
  const { view, profiles } = family();
  const { tree, csv } = buildExport(view, profiles, "family", NOW);
  expect(tree.people.length).toBe(9);
  expect(tree.people[0].living).toBe(true);
  const abel = tree.people.find((p) => p.id === "abel-marlowe")!;
  expect(abel.story).toBe("Remembered by his grandson Robin.");
  expect([abel.numbers, abel.children, abel.link])
    .toEqual([["4"], ["pat-hushwell"], "approved by the owner"]);
  expect(tree.records.length).toBe(5);
  expect(csv.split("\r\n")[0]).toContain("Evidence needed");
  expect(csv).toContain("No father suggested. Ask Robin");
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
