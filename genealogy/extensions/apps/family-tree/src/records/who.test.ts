import { expect, test } from "bun:test";
import { person } from "../testing.ts";
import { noteReader } from "./who.ts";

const read = noteReader([
  person("ann-low", { name: "Ann Low" }),
  person("ann-low-1801", { name: "Ann Low (Carter)" }),
  person("mary-ann-low", { name: "Mary Ann Low" }),
  person("abel-reed", { name: "Abel Reed", variants: ["Able Reid"] }),
  person("able-reid", { name: "Able Reid" }),
  person("john-poe", { name: "John Poe" }),
  person("john-poe-2", { name: "John Poe" }),
  person("enoch-vane", { name: "Enoch Vane" }),
  person("enoch-old", { name: "Enoch Vane", sameAs: "enoch-vane" }),
  person("dora-vane", { name: "Dora (wife of Enoch Vane)" }),
  person("nora-vane", { name: "Nora “Bee” Vane" }),
  person("ruth", { name: "Ruth" }),
]);

test("a note names someone by their exact ID", () => {
  expect(read("HARVEST 2026-12, unread. Person: ann-low (probable). Page 3 of 9"))
    .toEqual(["ann-low"]);
  expect(read("Person: ann-low-1801 or abel-reed.").sort())
    .toEqual(["abel-reed", "ann-low-1801"]);
  // One ID can start another, a file or an address.
  for (
    const note of [
      "held as ann-low-will-3",
      "from ann-low.jpg",
      "https://example.com/people/ann-low",
      "see files/ann-low/2",
      "ann-low#m1 is the widow",
      "the-ann-low",
    ]
  ) expect(read(note)).toEqual([]);
  // An ID that is an ordinary word has to be called one.
  expect(read("the book of ruth")).toEqual([]);
  expect(read("Person: ruth")).toEqual(["ruth"]);
});

test("or by their exact full name, never by part of it or something close", () => {
  expect(read("HARVEST 2026-12, unread. Abel Reed (certain, pension 9)"))
    .toEqual(["abel-reed"]);
  expect(read("Sold in Kentucky. Abel Reed's deed")).toEqual(["abel-reed"]);
  expect(read("The will of  Nora \"Bee\"\nVane")).toEqual(["nora-vane"]);
  for (
    const note of [
      "Reed",
      "Abel",
      "Reed, Abel",
      "abel reed",
      "Abel Reeds",
      "Abel Reede",
      "Abel B. Reed",
      "Abel Reed Low",
      "Abel Reed, Jr.",
      "Abel Reed Sr.",
      "Abel Reed (Smith)",
      "Abel Reed-Low",
      "Mrs. Abel Reed",
      "J. Abel Reed",
      "Ruth",
    ]
  ) expect(read(note)).toEqual([]);
  expect(read("Mary Ann Low, a widow")).toEqual(["mary-ann-low"]);
});

test("a name two people go by is nobody's, but one person's two IDs are one", () => {
  expect(read("The estate of John Poe")).toEqual([]);
  // Somebody else is also written that way.
  expect(read("The estate of Able Reid")).toEqual([]);
  expect(read("Person: john-poe-2. The estate of John Poe")).toEqual([
    "john-poe-2",
  ]);
  expect(read("The estate of Enoch Vane")).toEqual(["enoch-vane"]);
  expect(read("Person: enoch-old")).toEqual(["enoch-vane"]);
});

test("imported records say who they were filed under, brackets and all", () => {
  expect(
    read("Imported. Filed under A-20 (Abel Reed), A-21 (Ann Low (Carter)).")
      .sort(),
  ).toEqual(["abel-reed", "ann-low-1801"]);
  // Her husband is only part of her name.
  expect(read("Filed under A-22 (Dora (wife of Enoch Vane))."))
    .toEqual(["dora-vane"]);
  expect(read("Filed under A-2 (Reed), A-3 (John Poe). Filed under nobody."))
    .toEqual([]);
});
