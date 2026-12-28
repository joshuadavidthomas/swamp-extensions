import { expect, test } from "bun:test";
import type { ViewClaim } from "../data/view.ts";
import { APPROVED, link, person, viewOf } from "../testing.ts";
import {
  buildFamily,
  claimsAbout,
  isSettled,
  lineBelow,
  linkNote,
  linkState,
  relationAt,
  relationOf,
  rootFor,
  rootsOf,
  search,
  unlinked,
} from "./pedigree.ts";

test("only a proven, approved link is settled", () => {
  const state = (over: Partial<ViewClaim>) =>
    linkState(link("a", "father", "b", over));
  expect(state(APPROVED)).toBe("owner");
  expect(state({ ...APPROVED, approvedBy: "panel" })).toBe("judges");
  // The owner may approve a probable link, but it is still only probable.
  expect(state({ ...APPROVED, confidence: "probable" })).toBe("probable");
  expect(state({ ...APPROVED, confidence: undefined })).toBe("draft");
  expect(state({ status: "ready", confidence: "probable" })).toBe("probable");
  expect(state({ status: "ready", confidence: "proven" })).toBe("draft");
  for (const status of ["changed", "sent_back", "draft", "anything new"]) {
    for (const confidence of ["proven", "probable"] as const) {
      expect(isSettled(state({ ...APPROVED, status, confidence }))).toBe(false);
      expect(state({ ...APPROVED, status, confidence })).toBe("draft");
    }
  }
  expect(linkNote(link("a", "father", "b", { status: "changed" })))
    .toBe("approval lapsed");
});

test("numbers, sides and what is settled all the way down", () => {
  const family = buildFamily(viewOf(
    "me",
    ["me", "dad", "mum", "gran", "great"].map((id) => person(id)),
    [
      link("me", "mother", "mum"),
      link("me", "father", "dad", APPROVED),
      link("mum", "mother", "gran", APPROVED),
      link("dad", "mother", "great", APPROVED),
    ],
  ));
  const at = (id: string) => family.whereIs.get(id)![0];
  expect(family.root.parents.map((p) => p.person)).toEqual(["dad", "mum"]);
  expect(["me", "dad", "mum", "great", "gran"].map((id) => at(id).number))
    .toEqual(["1", "2", "3", "5", "7"]);
  expect(at("great").settled).toBe(true);
  // Approved itself, but it hangs from a draft.
  expect([at("gran").state, at("gran").settled]).toEqual(["owner", false]);
  expect(lineBelow(family, at("gran").key)).toEqual([at("mum").key, "1"]);
});

test("rivals, loops and people with two IDs", () => {
  const family = buildFamily(viewOf(
    "me",
    [
      person("me"),
      person("dad"),
      person("other"),
      person("old-dad", { sameAs: "dad" }),
    ],
    [
      link("me", "father", "old-dad"),
      link("me", "father", "dad", APPROVED),
      link("me", "father", "other"),
      link("me", "mother", "gone", { status: "set_aside" }),
      link("old-dad", "father", "me"),
    ],
  ));
  const fathers = family.root.parents;
  expect(fathers.map((p) => [p.person, p.state, p.candidates])).toEqual([
    ["dad", "owner", 2],
    ["other", "draft", 2],
  ]);
  expect(fathers[0].parents).toEqual([]);
  expect(claimsAbout(family, "dad").map((c) => c.object)).toEqual(["me"]);
});

test("a tree can start from anyone, and counts from them", () => {
  const view = viewOf(
    "me",
    ["me", "dad", "gran", "cousin", "aunt", "loner"].map((id) => person(id)),
    [
      link("me", "father", "dad"),
      link("dad", "mother", "gran"),
      link("cousin", "mother", "aunt"),
      link("aunt", "mother", "gran"),
    ],
  );
  const numbers = (root?: string) =>
    [...buildFamily(view, root).places.values()]
      .map((p) => `${p.number} ${p.person}`);
  expect(numbers()).toEqual(["1 me", "2 dad", "5 gran"]);
  expect(numbers("cousin")).toEqual(["1 cousin", "3 aunt", "7 gran"]);
  expect(numbers("loner")).toEqual(["1 loner"]);
});

test("the people a tree is kept for, in views old and new", () => {
  const people = [
    person("me"),
    person("wife"),
    person("wife-again", { sameAs: "wife" }),
  ];
  const old = viewOf("me", people);
  expect("probands" in old).toBe(false);
  expect(rootsOf(old)).toEqual(["me"]);
  const probands = ["me", "wife-again", "wife"];
  expect(rootsOf(viewOf("me", people, [], { probands })))
    .toEqual(["me", "wife"]);
  expect(rootFor(old, "wife-again")).toBe("wife");
  expect(buildFamily(old, "wife-again").root.person).toBe("wife");
  expect(rootFor(old, "nobody")).toBe(null);
});

test("a fan of bad drafts can't hang the page", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `p${i}`);
  const claims = ids.flatMap((id, i) =>
    ids.slice(i + 1, i + 5).flatMap((parent) => [
      link(id, "father", parent),
      link(id, "mother", parent),
    ])
  );
  const family = buildFamily(viewOf("p0", ids.map((id) => person(id)), claims));
  expect(family.places.size).toBeLessThanOrEqual(5000);
});

test("search looks at names first, then places and stories", () => {
  const family = buildFamily(viewOf("a", [
    person("a", { name: "Ann Marlowe", story: "She knew Ezra Drumm" }),
    person("b", { name: "Ezra Fenwick", places: ["Marlowe, Ohio"] }),
    person("c", { name: "Zoë Pruett", variants: ["Zoey Prewitt"] }),
    person("d", { name: "Ezra Fenwick", sameAs: "b" }),
  ]));
  const found = (text: string) => search(family, text).map((p) => p.id);
  expect(found("ezra")).toEqual(["b", "a"]);
  expect(found("marlowe")).toEqual(["a", "b"]);
  expect(found("ezra marlowe")).toEqual(["b", "a"]);
  expect(found("zoe")).toEqual(["c"]);
  expect(found("prewitt")).toEqual(["c"]);
  expect(found("nobody")).toEqual([]);
  expect(found(" ")).toEqual([]);
});

test("relations by number", () => {
  expect(relationOf("1")).toBe("Start of the tree");
  expect(relationOf("3")).toBe("Mother");
  expect(relationOf("5")).toBe("Grandmother (father's mother)");
  expect(relationOf("8")).toBe("Great-grandfather (father's father's father)");
  expect(relationOf("65")).toBe("4× great-grandmother");
});

test("someone in another tree isn't called unlinked", () => {
  const family = buildFamily(
    viewOf(
      "me",
      ["me", "wife", "dad", "sister", "stray", "gone"].map((id) => person(id)),
      [
        link("me", "spouse", "wife"),
        link("me", "father", "dad"),
        link("sister", "father", "dad"),
        link("me", "father", "gone", { status: "set_aside" }),
      ],
    ),
    "wife",
  );
  const ids = (roots: string[]) => unlinked(family, roots).map((p) => p.id);
  expect(ids(["wife"])).toEqual(["gone", "stray"]);
  expect(ids(["wife", "stray"])).toEqual(["gone"]);
});

test("children use the surest claim across aliases and never get ancestor numbers", () => {
  const family = buildFamily(viewOf(
    "a",
    [
      ...["a", "b", "c", "d", "e"].map((id) => person(id)),
      person("old-a", { sameAs: "a" }),
      person("old-b", { sameAs: "b" }),
    ],
    [
      link("old-b", "father", "a"),
      link("b", "father", "old-a", APPROVED),
      link("b", "mother", "a"),
      link("c", "mother", "old-b", { status: "ready", confidence: "probable" }),
      link("d", "father", "c", { ...APPROVED, approvedBy: "panel" }),
      link("e", "mother", "a", { status: "set_aside" }),
    ],
  ));
  const [b] = family.root.children;
  const [c] = b.children;
  const [d] = c.children;
  expect(family.root.children.length).toBe(1);
  expect(family.places.size).toBe(4);
  expect([b.person, b.state, b.settled]).toEqual(["b", "owner", true]);
  expect([c.state, c.settled]).toEqual(["probable", false]);
  expect([d.state, d.settled]).toEqual(["judges", false]);
  expect([b, c, d].map(relationAt)).toEqual([
    "Child",
    "Grandchild",
    "Great-grandchild",
  ]);
  expect([b, c, d].map((p) => p.number)).toEqual([null, null, null]);
  expect(family.whereIs.get("d")?.[0]).toBe(d);
  expect(lineBelow(family, d.key)).toEqual([c.key, b.key, family.root.key]);
  expect(search(family, "#null")).toEqual([]);
});

test("looping and converging draft lines show each descendant once", () => {
  const family = buildFamily(viewOf(
    "a",
    ["a", "b", "c", "d"].map((id) => person(id)),
    [
      link("a", "father", "a"),
      link("b", "father", "a"),
      link("c", "father", "a"),
      link("d", "mother", "b"),
      link("d", "father", "c"),
      link("b", "mother", "d"),
    ],
  ));
  expect([...family.places.values()].map((p) => p.person)).toEqual([
    "a",
    "b",
    "c",
    "d",
  ]);
  expect(family.whereIs.get("d")![0].children).toEqual([]);
});
