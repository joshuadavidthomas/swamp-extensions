import { expect, test } from "bun:test";
import { link, person, viewOf } from "../testing.ts";
import { CARD, connector, frame, initiallyOpen, layOut } from "./layout.ts";
import { buildFamily } from "./pedigree.ts";

const SEVEN_IDS = ["a", "b", "c", "d", "e", "f", "g"];

const { root } = buildFamily(viewOf(
  "a",
  SEVEN_IDS.map((id) => person(id)),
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
  expect(cards.find((c) => c.place.person === "b")!.parents!.folded).toBe(2);
});

test("without children, the pedigree keeps its original coordinates and bounds", () => {
  const layout = layOut(root, initiallyOpen);
  expect(
    layout.cards.map(({ place, x, y }) => [place.number, x, Number(y.toFixed(2))]),
  ).toEqual([
    ["1", 0, 0],
    ["2", 300, -113.95],
    ["3", 300, 113.95],
    ["4", 600, -166.95],
    ["5", 600, -60.95],
    ["6", 600, 60.95],
    ["7", 600, 166.95],
  ]);
  expect([layout.left, layout.top, layout.width, layout.height]).toEqual([
    0,
    -166.95,
    836,
    421.9,
  ]);
});

const hourglass = buildFamily(viewOf(
  "a",
  SEVEN_IDS.map((id) => person(id)),
  [
    link("a", "father", "b"),
    link("a", "mother", "c"),
    link("d", "father", "a"),
    link("e", "father", "a"),
    link("f", "mother", "d"),
    link("g", "mother", "f"),
  ],
)).root;

test("both halves share one root and connectors meet the facing edges", () => {
  const { cards, links, left, top, width, height } = layOut(
    hourglass,
    initiallyOpen,
  );
  expect(cards.length).toBe(6);
  expect(links.length).toBe(5);
  expect(cards.filter((c) => c.x === 0).map((c) => [c.place.person, c.y]))
    .toEqual([["a", 0]]);
  expect(left).toBe(-600);
  expect(width).toBe(900 + CARD.width);
  for (const { x, y } of cards) {
    expect(x).toBeGreaterThanOrEqual(left);
    expect(y).toBeGreaterThanOrEqual(top);
    expect(x + CARD.width).toBeLessThanOrEqual(left + width);
    expect(y + CARD.height).toBeLessThanOrEqual(top + height);
    for (const other of cards) {
      if (other.x === x && other.y !== y) {
        expect(Math.abs(other.y - y)).toBeGreaterThan(CARD.height);
      }
    }
  }
  for (const { from, to } of links) {
    if (to.place.number !== null) continue;
    expect(to.x + CARD.width).toBeLessThan(from.x);
    const path = connector(from, to);
    expect(path.startsWith(`M${from.x},${from.y + CARD.height / 2}H`)).toBe(
      true,
    );
    expect(path.endsWith(`H${to.x + CARD.width}`)).toBe(true);
  }
});

test("descendant folds are independent, even on the root", () => {
  const start = layOut(hourglass, initiallyOpen);
  const first = start.cards[0];
  expect(first.children!.key).not.toBe(first.parents!.key);
  expect(start.cards.find((c) => c.place.person === "f")!.children!.folded)
    .toBe(1);
  const all = layOut(hourglass, () => true);
  expect(all.left).toBe(-900);
  expect(all.cards.length).toBe(7);
  const folded = layOut(hourglass, (place) => place.person !== "d");
  expect(folded.cards.find((c) => c.place.person === "d")!.children!.folded)
    .toBe(2);
  expect(folded.left).toBe(-300);
  const right = layOut(hourglass, (_, side) => side === "parents");
  expect(right.cards[0].children!.folded).toBe(4);
  expect(right.left).toBe(0);
  expect(right.cards.map((c) => c.place.person)).toEqual(["a", "b", "c"]);
  const left = layOut(hourglass, (_, side) => side === "children");
  expect(left.cards[0].parents!.folded).toBe(2);
  expect(left.cards.map((c) => c.place.person)).toEqual([
    "a",
    "d",
    "e",
    "f",
    "g",
  ]);
});

test("opening centers the root and fitting includes both extremes, even on a phone", () => {
  const layout = layOut(hourglass, initiallyOpen);
  for (const w of [375, 1280]) {
    const first = frame(layout, w, 600, false);
    expect(first.x + CARD.width * first.k / 2).toBeCloseTo(w / 2);
    expect(first.y + CARD.height * first.k / 2).toBeCloseTo(300);
    const fit = frame(layout, w, 600, true);
    for (const card of layout.cards) {
      expect(fit.x + fit.k * card.x).toBeGreaterThanOrEqual(27.99);
      expect(fit.x + fit.k * (card.x + CARD.width)).toBeLessThanOrEqual(
        w - 27.99,
      );
      expect(fit.y + fit.k * card.y).toBeGreaterThanOrEqual(27.99);
      expect(fit.y + fit.k * (card.y + CARD.height)).toBeLessThanOrEqual(
        572.01,
      );
    }
  }
  expect(frame(layOut(root, initiallyOpen), 1280, 600, false)).toEqual({
    x: 28,
    y: 256,
    k: 1,
  });
});
