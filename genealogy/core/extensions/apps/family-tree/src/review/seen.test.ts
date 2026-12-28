import { expect, test } from "bun:test";
import { readClaim, readRecord, type Stored } from "../data/stored.ts";
import { basisShown, readRefusal, sameBasis } from "./seen.ts";

const day = (n: number) => `2026-01-0${n}T00:00:00Z`;
const items = (...specs: [string, object][]): Stored[] =>
  specs.map(([specName, content]) => ({
    name: specName,
    modelName: "x",
    specName,
    content,
  }));

test("the basis follows what is on the page", () => {
  const claim = readClaim(
    "c",
    items(["proposal", { reason: "r" }], ["case", { at: day(5) }], [
      "evidence",
      { record: "will", effect: "supports", at: day(4) },
    ], ["evidence", { record: "gone", effect: "contradicts", at: day(4) }]),
  );
  const will = (...more: [string, object][]) =>
    new Map([["will", readRecord(
      "will",
      items(["citation", { title: "t", form: "image" }], [
        "scanInfo",
        { file: "a.jpg", at: day(1) },
      ], ["reading", { reader: "a", text: "x", at: day(2) }], ...more),
    )]]);
  const shown = basisShown(claim, will());
  expect(shown).toEqual({
    case: day(5),
    will: `supports ${day(4)} ${day(2)}`,
    gone: `contradicts ${day(4)} `,
  });
  expect(sameBasis(shown, basisShown(claim, will()))).toBe(true);
  for (
    const change of [
      ["settlement", { at: day(3) }],
      ["dispute", { at: day(3) }],
      ["reading", { reader: "b", text: "y", at: day(3) }],
      // A new page: the readings from before it no longer count.
      ["scanInfo", { file: "b.jpg", at: day(3) }],
    ] as [string, object][]
  ) expect(sameBasis(shown, basisShown(claim, will(change)))).toBe(false);
});

test('a record named "case" does not collide with the argument timestamp', () => {
  const makeClaim = (caseAt: string) =>
    readClaim(
      "c",
      items(
        ["proposal", { reason: "r" }],
        ["case", { at: caseAt }],
        ["evidence", { record: "case", effect: "supports", at: day(4) }],
      ),
    );
  const makeRecords = (readingAt: string) =>
    new Map([[
      "case",
      readRecord(
        "case",
        items(
          ["citation", { title: "Probate case", form: "image" }],
          ["scanInfo", { file: "a.jpg", at: day(1) }],
          ["reading", { reader: "a", text: "x", at: readingAt }],
        ),
      ),
    ]]);
  const shown = basisShown(makeClaim(day(5)), makeRecords(day(2)));
  expect(shown).toEqual({
    case: day(5),
    "record:case": `supports ${day(4)} ${day(2)}`,
  });
  expect(sameBasis(shown, basisShown(makeClaim(day(6)), makeRecords(day(2)))))
    .toBe(false);
  expect(sameBasis(shown, basisShown(makeClaim(day(5)), makeRecords(day(3)))))
    .toBe(false);
  expect(
    sameBasis({ case: day(5), constructor: "contradicts t1 t2" }, {
      case: day(5),
    }),
  ).toBe(false);
});

test("a refusal says which claims to look at again", () => {
  const { byClaim, rest } = readRefusal(
    "Nothing was approved.\n- one: changed since it was shown (will).\n- one: it is draft.\n- two and three can't both stand.",
    ["one", "two", "three"],
  );
  expect([...byClaim]).toEqual([
    ["one", "Changed since it was shown (will). It is draft."],
  ]);
  expect(rest).toEqual(["two and three can't both stand."]);
  const rivals =
    "Nothing was approved.\n- old (Ann is the mother of Bo) and one (Cat is the mother of Bo) can't both stand.";
  expect([...readRefusal(rivals, ["one"]).byClaim]).toEqual([
    ["one", 'It can\'t stand beside "Ann is the mother of Bo".'],
  ]);
  expect(readRefusal(rivals, ["one", "old"]).byClaim.size).toBe(2);
  expect(readRefusal("The socket closed", ["one"]).rest)
    .toEqual(["The socket closed"]);
});
