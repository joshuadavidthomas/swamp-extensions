import { expect, test } from "bun:test";
import {
  buildList,
  type FiledRecord,
  findRecords,
  NO_SITE,
  onFileFor,
  siteOf,
  sitesIn,
  type Status,
} from "./list.ts";
import type { JsonRecord } from "../data/stored.ts";
import type { Kept, Part, Row } from "./load.ts";

type Entry = [string, number, JsonRecord?];
type Mark = [string, number, JsonRecord];

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
/** Rows as [whose, when, fields]. */
const kept = (
  parts: Partial<Record<Part, Entry[]>>,
): Kept => {
  const rows = (part: Part) =>
    new Map((parts[part] ?? []).map(([owner, at, over], i): [string, Row] => [
      `${owner} ${i}`,
      { owner, name: `${i}`, at: day(at), ...over },
    ]));
  return {
    citation: rows("citation"),
    page: rows("page"),
    mark: rows("mark"),
    mayBe: rows("mayBe"),
    evidence: rows("evidence"),
    event: rows("event"),
  };
};
const page = (added: number, over = {}) => ({
  spec: "scanInfo",
  file: "a.jpg",
  bytes: 9,
  read: true,
  addedFrom: "",
  added: day(added),
  ...over,
});
const list = (parts: Parameters<typeof kept>[0], inNote: string[] = []) =>
  buildList(kept(parts), (id) => id === "old-ann" ? "ann" : id, () => inNote);
const names = (found: FiledRecord[]) => found.map((r) => r.record);

test("records come newest first, by when they first came in", () => {
  const found = list({
    // Cited again on the 9th, though its scan has been here since the 2nd.
    citation: [["old", 9], ["new", 5], ["mid", 3], ["also-mid", 3]],
    page: [["old", 9, page(2)], ["old", 9, page(4, { file: "b.jpg" })]],
  });
  expect(names(found)).toEqual(["new", "also-mid", "mid", "old"]);
  expect(found.at(-1)!.added).toBe(day(2));
});

test("read and settled mean the record as it is now", () => {
  const reading = (at: number): Mark => [
    "r",
    at,
    { spec: "reading" },
  ];
  const state = (
    marks: Mark[],
    pages = [page(1)],
  ) =>
    list({
      citation: [["r", 1]],
      page: pages.map((p) => ["r", 1, p]),
      mark: marks,
    })[0].state;
  const settled: typeof marks[number] = ["r", 4, { spec: "settlement" }];
  const marks = [reading(2), reading(3)];
  expect(state([], [])).toBe("none");
  expect(state([], [page(1, { spec: "workingCopy" })])).toBe("none");
  expect(state([])).toBe("unread");
  expect(state(marks)).toBe("read");
  expect(state([...marks, settled])).toBe("settled");
  expect(state([...marks, settled, reading(5)])).toBe("read");
  expect(state([...marks, ["r", 5, { spec: "dispute" }]])).toBe("unread");
  expect(state([...marks, settled], [page(1), page(6)])).toBe("unread");
  // A page only stored for later doesn't undo what was read.
  expect(state([...marks, settled], [page(1), page(6, { read: false })]))
    .toBe("settled");

  // Changing citation.part + adding a fresh reading never resurrects an obsolete settlement.
  const stateWithCitation = (
    citation: JsonRecord,
    recordMarks: Mark[],
    pages = [page(1, { sha256: "aaa" })],
  ) =>
    list({
      citation: [["r", 1, citation]],
      page: pages.map((p) => ["r", 1, p]),
      mark: recordMarks,
    })[0].state;
  const oldBasis = { scans: ["aaa"], part: "lines 1-10", disputeAt: null };
  const newBasis = { scans: ["aaa"], part: "lines 20-30", disputeAt: null };
  const oldReading: Mark = ["r", 2, { spec: "reading", basis: oldBasis }];
  const oldSettlement: Mark = ["r", 3, { spec: "settlement", basis: oldBasis }];
  const freshReading: Mark = ["r", 5, { spec: "reading", basis: newBasis }];
  const freshSettlement: Mark = [
    "r",
    6,
    { spec: "settlement", basis: newBasis },
  ];

  // Immediately after part changes: unread.
  expect(
    stateWithCitation(
      { part: "lines 20-30", partChangedAt: day(4) },
      [oldReading, oldSettlement],
    ),
  ).toBe("unread");
  // After adding a fresh reading: read, NOT settled.
  expect(
    stateWithCitation(
      { part: "lines 20-30", partChangedAt: day(4) },
      [oldReading, oldSettlement, freshReading],
    ),
  ).toBe("read");
  // Even if an obsolete settlement is stamped later or partChangedAt is absent, basis mismatch blocks it.
  expect(
    stateWithCitation(
      { part: "lines 20-30" },
      [
        oldReading,
        ["r", 7, { spec: "settlement", basis: oldBasis }],
        freshReading,
      ],
    ),
  ).toBe("read");
  // Once settled on the new basis, it becomes settled again.
  expect(
    stateWithCitation(
      { part: "lines 20-30", partChangedAt: day(4) },
      [oldReading, oldSettlement, freshReading, freshSettlement],
    ),
  ).toBe("settled");
});

test("what rests on a record is kept apart from who it may be about", () => {
  const found = list({
    citation: [["a", 1], ["b", 2], ["c", 3], ["d", 4], ["e", 5]],
    evidence: [["claim-1", 1, { record: "a" }], ["claim-1", 1, { record: "a" }]],
    event: [["old-ann", 1, { records: [["b"], [], ["e", "b"]] }]],
    mayBe: [
      ["a", 1, { people: ["ann"], by: "x" }],
      ["c", 1, { people: ["old-ann", "ann"], by: "x" }],
      ["d", 1, { people: [], by: "x" }],
    ],
  }, ["ann"]);
  const by = Object.fromEntries(found.map((r) => [r.record, r]));
  expect([by.a.claims, by.b.events]).toEqual([["claim-1"], ["ann"]]);
  expect(by.c.mayBe).toEqual({ people: ["ann"], from: "said", by: "x" });
  // Somebody said it is about nobody, which beats the note.
  expect(by.d.mayBe).toEqual({ people: [], from: "said", by: "x" });
  expect(by.e.events).toEqual(["ann"]);
  expect(by.e.mayBe).toEqual({ people: ["ann"], from: "note", by: "" });
  expect(names(onFileFor(found, "ann"))).toEqual(["c"]);
});

test("a site is where the scan came from, or else where the link goes", () => {
  expect(siteOf("fold3 123", "https://www.newspapers.com/x")).toBe("Fold3");
  expect(siteOf("", "https://www.newspapers.com/x")).toBe("Newspapers.com");
  expect(siteOf("/tmp/fold3 1.jpg", "https://ia9.us.archive.org/1"))
    .toBe("Archive.org");
  expect(siteOf("", "https://notloc.gov/1")).toBe("notloc.gov");
  expect(siteOf("constructor 1", "")).toBe(NO_SITE);
  expect(siteOf("", "not a link")).toBe(NO_SITE);
});

test("records are found by status, site and every word", () => {
  const found = list({
    citation: [
      ["will-1820", 1, { title: "Will of A. Lów", note: "Book 3" }],
      ["deed-7", 2, { title: "Deed", url: "https://fold3.com/7" }],
      ["tax-9", 3, { title: "Tax list", url: "https://fold3.com/9" }],
    ],
    page: [["deed-7", 2, page(2)], ["tax-9", 3, page(3)]],
    mark: [["tax-9", 4, { spec: "reading" }]],
    evidence: [["claim", 1, { record: "tax-9" }]],
    mayBe: [["deed-7", 2, { people: ["ann"], by: "x" }]],
  });
  const find = (text = "", status: Status = "", site = "") =>
    names(
      findRecords(
        found,
        { text, status, site },
        (id) => id === "ann" ? "Ann Example" : id,
      ),
    );
  expect(find()).toEqual(["tax-9", "deed-7", "will-1820"]);
  expect(find("low WILL")).toEqual(["will-1820"]);
  expect(find("book 3")).toEqual(["will-1820"]);
  expect(find("deed-7")).toEqual(["deed-7"]);
  expect(find("example ann")).toEqual(["deed-7"]);
  expect(find("deed book")).toEqual([]);
  expect(find("", "cited")).toEqual(["tax-9"]);
  expect(find("", "on_file")).toEqual(["deed-7", "will-1820"]);
  // One with nothing to read isn't waiting to be read.
  expect(find("", "unread")).toEqual(["deed-7"]);
  expect(find("", "on_file", "Fold3")).toEqual(["deed-7"]);
  expect(sitesIn(found)).toEqual([["Fold3", 2], [NO_SITE, 1]]);
});
