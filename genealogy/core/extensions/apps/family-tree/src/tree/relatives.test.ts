import { expect, test } from "bun:test";
import type { ViewClaim, ViewPerson } from "../data/view.ts";
import { APPROVED, link, person, viewOf } from "../testing.ts";
import { buildFamily } from "./pedigree.ts";
import { siblingsOf, spousesOf } from "./relatives.ts";

const of = (claims: ViewClaim[], people: ViewPerson[] = []) =>
  buildFamily(viewOf("me", [person("me"), ...people], claims));
const siblings = (claims: ViewClaim[], people?: ViewPerson[], who = "me") =>
  siblingsOf(of(claims, people), who).map((s) => `${s.person}: ${s.shares}`);
const father = (child: string, parent: string, over: Partial<ViewClaim> = {}) =>
  link(child, "father", parent, over);
const mother = (child: string, parent: string, over: Partial<ViewClaim> = {}) =>
  link(child, "mother", parent, over);

test("a marriage counts from either side, once, by its surest claim", () => {
  const family = of([
    link("me", "spouse", "ann"),
    link("ann", "spouse", "me", APPROVED),
    link("bea", "spouse", "me"),
    link("me", "spouse", "gone", { status: "set_aside" }),
    link("me", "spouse", "returned", { status: "sent_back" }),
    link("me", "spouse", "turned-down", { rejected: true }),
    link("me", "spouse", "me-again"),
    link("cy", "spouse", "dot"),
  ], [person("me-again", { sameAs: "me" })]);
  expect(spousesOf(family, "me").map((s) => [s.person, s.claim.status]))
    .toEqual([["ann", "signed_off"], ["bea", "draft"]]);
  expect(spousesOf(family, "ann").map((s) => s.person)).toEqual(["me"]);
});

test("half is only said when both other parents are on file and differ", () => {
  const ours = [father("me", "dad"), mother("me", "mum")];
  expect(siblings([
    ...ours,
    mother("half", "mum"),
    father("half", "other"),
    mother("unsure", "mum"),
    father("full", "dad"),
    mother("full", "mum"),
    father("stranger", "other"),
  ])).toEqual([
    "full: Same parents",
    "half: Half, same mother",
    "unsure: Same mother",
  ]);
  // Ours is the one missing.
  expect(siblings([ours[1], mother("sib", "mum"), father("sib", "other")]))
    .toEqual(["sib: Same mother"]);
});

test("nobody is a sibling through a parent who isn't settled on", () => {
  const rivals = [father("me", "x"), father("me", "y")];
  const theirs = [father("of-x", "x"), father("of-y", "y")];
  expect(siblings([...rivals, ...theirs])).toEqual([]);
  // Approving one settles it, and so does throwing the other out.
  expect(siblings([father("me", "x", APPROVED), rivals[1], ...theirs]))
    .toEqual(["of-x: Same father"]);
  for (const out of [
    { status: "set_aside" },
    { status: "sent_back" },
    { rejected: true },
  ]) {
    expect(siblings([rivals[0], father("me", "y", out), ...theirs]))
      .toEqual(["of-x: Same father"]);
  }
  // Rivals for a sibling's other parent leave "half" unknown.
  expect(siblings([
    father("me", "dad"),
    mother("me", "mum"),
    father("sib", "dad"),
    mother("sib", "mum"),
    mother("sib", "other"),
  ])).toEqual(["sib: Same father"]);
});

test("one person under two IDs is not their own sibling", () => {
  const claims = [
    father("me", "dad"),
    father("me-again", "dad"),
    father("sib", "dad-again"),
    father("sib-again", "dad"),
  ];
  const merged = [
    person("me-again", { sameAs: "me" }),
    person("dad-again", { sameAs: "dad" }),
    person("sib-again", { sameAs: "sib" }),
  ];
  expect(siblings(claims, merged)).toEqual(["sib: Same father"]);
  // Nobody has approved it yet, but it could be them.
  const maybe = link("me-again", "same_person", "me");
  expect(siblings([...claims.slice(0, 2), maybe])).toEqual([]);
  expect(siblings([...claims.slice(0, 2), { ...maybe, status: "set_aside" }]))
    .toEqual(["me-again: Same father"]);
  // Two mothers who may be one don't make a half sibling.
  expect(siblings([
    father("me", "dad"),
    father("sib", "dad"),
    mother("me", "mum"),
    mother("sib", "mum-again"),
    link("mum-again", "same_person", "mum"),
  ])).toEqual(["sib: Same father"]);
});

test("a sibling is only as sure as the weakest link between them", () => {
  const state = (over: Partial<ViewClaim>) =>
    siblingsOf(
      of([father("me", "dad", APPROVED), father("sib", "dad", over)]),
      "me",
    )[0].claim.status;
  expect(state(APPROVED)).toBe("signed_off");
  expect(state({ status: "ready", confidence: "probable" })).toBe("ready");
  // "Half" rests on the other two parents as well.
  const half = siblingsOf(
    of([
      father("me", "dad", APPROVED),
      father("sib", "dad", APPROVED),
      mother("me", "mum", APPROVED),
      mother("sib", "other"),
    ]),
    "me",
  )[0];
  expect([half.shares, half.claim.object]).toEqual([
    "Half, same father",
    "other",
  ]);
});
