import { expect, test } from "bun:test";
import { link, person, viewOf } from "../testing.ts";
import { CARD, layOut } from "./layout.ts";
import { buildFamily } from "./pedigree.ts";

const { root } = buildFamily(viewOf(
  "a",
  "abcdefg".split("").map((id) => person(id)),
  [
    link("a", "father", "b"),
    link("a", "mother", "c"),
    link("b", "father", "d"),
    link("b", "mother", "e"),
    link("c", "father", "f"),
    link("c", "mother", "g"),
  ],
));

test("parents stand to the right, fathers above, and nobody overlaps", () => {
  const { cards, links, height } = layOut(root, () => true);
  expect(cards.length).toBe(7);
  for (const { from, to } of links) {
    expect(to.x).toBeGreaterThan(from.x + CARD.width);
    const father = to.place.via!.kind === "father";
    expect(father ? to.y < from.y : to.y > from.y).toBe(true);
  }
  for (const a of cards) {
    for (const b of cards) {
      if (a === b || a.x !== b.x) continue;
      expect(Math.abs(a.y - b.y)).toBeGreaterThan(CARD.height);
    }
  }
  expect(height).toBeGreaterThan(4 * CARD.height);
});

test("a folded branch says how many it holds", () => {
  const { cards } = layOut(root, (p) => p.person !== "b");
  expect(cards.length).toBe(5);
  expect(cards.find((c) => c.place.person === "b")!.folded).toBe(2);
});
