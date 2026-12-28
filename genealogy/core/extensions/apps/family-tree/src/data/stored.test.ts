import { expect, test } from "bun:test";
import {
  inOrder,
  type JsonValue,
  readCitation,
  readClaim,
  readCorrections,
  readEvent,
  readProfile,
  readRecord,
  readShareable,
  readStories,
  readTreeChecks,
} from "./stored.ts";
import { readView } from "./view.ts";

const item = (specName: string, content: JsonValue, name = specName) => ({
  name,
  modelName: "ann",
  specName,
  content,
});
const events = (...saved: JsonValue[]) =>
  readProfile([item("profile", { name: "Ann Example", events: saved })])!
    .events!;
const typed = (raw: string, sort: string) => ({ raw, kind: "exact", sort });

test("events look the same in the shape they had and the one they have", () => {
  const [was, is] = events(
    { type: "birth", date: "1912-04-27", place: "Ohio", record: "bible" },
    {
      type: "birth",
      date: { ...typed("1912-04-27", "1912-04-27"), start: { year: 1912 } },
      place: { raw: "Ohio", parts: ["Ohio"], state: "Ohio" },
      records: ["bible"],
      participants: [],
    },
  );
  expect(is).toEqual(was);
  expect(was).toMatchObject({
    date: "1912-04-27",
    sort: "1912-04-27",
    place: "Ohio",
    records: ["bible"],
  });
  for (const odd of [null, 3, {}, { date: 3, place: [], records: "x" }]) {
    expect(events(odd)[0]).toMatchObject({ type: "event", records: [] });
  }
  expect(readProfile([item("profile", { name: "Ann" })])!.events).toEqual([]);
});

test("a timeline goes by date in either shape, and what has none comes last", () => {
  const dates = [
    "about 1900",
    undefined,
    typed("May 1880", "1880-05"),
    "1880-02-01",
    { raw: "undated stone", kind: "phrase" },
  ];
  expect(
    inOrder(events(...dates.map((date) => ({ type: "census", date }))))
      .map((e) => e.date),
  ).toEqual(["1880-02-01", "May 1880", "about 1900", undefined, "undated stone"]);
});

test("a citation shows its own words in either shape", () => {
  const read = (date: JsonValue, place: JsonValue) =>
    readRecord("will", [
      item("citation", { title: "A will", form: "image", date, place }),
    ]).citation!;
  expect(read(typed("May 1880", "1880-05"), { raw: "Ohio", parts: ["Ohio"] }))
    .toEqual(read("May 1880", "Ohio"));
  expect([read("", "").date, read(undefined, null).place])
    .toEqual([undefined, undefined]);
});

test("stories are read in order, whatever is missing", () => {
  const stories = readStories([
    item("story", { title: "Later", body: "b", date: "1920" }, "story-later"),
    item("story", { title: "Flood", date: typed("1903", "1903") }, "story-flood"),
    item("story", null),
  ]);
  expect(stories.map((s) => [s.title, s.date, s.visibility])).toEqual([
    ["Flood", "1903", "private"],
    ["Later", "1920", "private"],
  ]);
});

test("readRecord suppresses stale settlements and readings with an outdated basis", () => {
  const detail = readRecord("will", [
    item("citation", { title: "Will", form: "image" }),
    item("scanInfo", { file: "p1.jpg", sha256: "aaa", read: true, at: "2026-01-01T00:00:00Z" }, "info-p1"),
    item("scanInfo", { file: "p2.jpg", sha256: "bbb", read: true, at: "2026-01-03T00:00:00Z" }, "info-p2"),
    item("reading", {
      reader: "reader-1 (m)",
      text: "Old reading stamped late",
      at: "2026-01-04T00:00:00Z",
      basis: { scans: ["aaa"], part: null, disputeAt: null },
    }, "reading-old"),
    item("reading", {
      reader: "reader-2 (m)",
      text: "Fresh reading of both pages",
      at: "2026-01-04T00:00:00Z",
      basis: { scans: ["aaa", "bbb"], part: null, disputeAt: null },
    }, "reading-fresh"),
    item("settlement", {
      by: "owner",
      differences: "none",
      text: "Old settlement before p2 arrived",
      at: "2026-01-02T00:00:00Z",
    }),
  ]);
  expect(detail.settlement).toBeNull();
  expect(detail.readings.map((r) => r.text)).toEqual([
    "Fresh reading of both pages",
  ]);

  // Changing citation part also invalidates all old readings and the old settlement.
  const partChanged = readRecord("will", [
    item("citation", { title: "Will", form: "image", part: "lines 20-30" }),
    item(
      "scanInfo",
      { file: "p1.jpg", sha256: "aaa", read: true, at: "2026-01-01T00:00:00Z" },
      "info-p1",
    ),
    item(
      "reading",
      {
        reader: "reader-1 (m)",
        text: "Old lines 1-10",
        at: "2026-01-02T00:00:00Z",
        basis: { scans: ["aaa"], part: "lines 1-10", disputeAt: null },
      },
      "reading-1",
    ),
    item("settlement", {
      by: "owner",
      differences: "none",
      text: "Old settled text",
      at: "2026-01-03T00:00:00Z",
    }),
  ]);
  expect(partChanged.readings).toEqual([]);
  expect(partChanged.settlement).toBeNull();
});

test("readEvent decodes strict person/nameRef participants and drops malformed ones", () => {
  const parsed = readEvent({
    type: "marriage",
    date: { raw: "between 1840 and 1845", kind: "between", sort: "1840", start: { year: 1840 }, end: { year: 1845 } },
    participants: [
      { person: "ann-example", role: "bride" },
      { nameRef: "will-1820#m1", role: "witness" },
      { person: "both", nameRef: "will-1820#m2", role: "invalid" },
      { role: "missing-target" },
      "not-an-object",
    ],
  });
  expect(parsed.years).toEqual([1840, 1845]);
  expect(parsed.participants).toEqual([
    { person: "ann-example", role: "bride" },
    { nameRef: "will-1820#m1", role: "witness" },
  ]);
});

test("boundary decoders drop malformed records while preserving valid ones", () => {
  expect(readShareable([item("citation", { title: "T", form: "image", visibility: "shareable" })])).toBe(true);
  expect(readShareable([item("citation", { title: "T", form: "image", visibility: "private" })])).toBe(false);
  expect(readCitation([item("citation", null)])).toBeNull();

  const corrections = readCorrections([
    item("correction", {
      site: "Find a Grave",
      url: "https://example.com/1",
      about: "birth year",
      says: "1881",
      shouldSay: "1880",
      because: "census",
      by: "agent",
      at: "2026-01-01T00:00:00Z",
      status: "open",
      statusAt: "2026-01-01T00:00:00Z",
    }, "correction-1"),
    item("correction", { site: "Broken", status: "bogus" }, "correction-bad"),
  ]);
  expect(corrections.map((c) => [c.person, c.name, c.status])).toEqual([
    ["ann", "correction-1", "open"],
  ]);

  const checks = readTreeChecks([
    item("treeCheck", {
      site: "FamilySearch",
      looked: "L1",
      result: "none",
      by: "agent",
      at: "2026-01-02T00:00:00Z",
    }),
    item("treeCheck", { site: "Incomplete" }),
  ]);
  expect(checks).toHaveLength(1);

  const claim = readClaim("c1", [
    item("proposal", { reason: "census match", by: "researcher" }),
    item("verdict", {
      by: "judge",
      argument: "solid",
      model: "m1",
      vote: "proven",
      weakestPoint: "none",
      at: "2026-01-02T00:00:00Z",
    }),
    item("verdict", { model: "broken", vote: "maybe", at: "2026-01-01T00:00:00Z" }),
  ]);
  expect(claim.reason).toBe("census match");
  expect(claim.suggestedBy).toBe("researcher");
  expect(claim.verdicts.map((v) => v.model)).toEqual(["m1"]);
});

test("readView validates views and normalizes legacy living flags", () => {
  const basePerson = {
    id: "ann",
    name: "Ann Example",
    variants: [],
    sex: "female",
    places: [],
    story: "",
    records: [],
  };
  const view = readView({
    proband: "ann",
    at: "2026-01-01T00:00:00Z",
    people: [
      { ...basePerson, id: "deceased-legacy", living: false },
      { ...basePerson, id: "living-legacy", living: true },
      { ...basePerson, id: "unknown-legacy" },
      { ...basePerson, id: "explicit-status", status: "deceased", living: true },
    ],
    claims: [],
    toReview: [],
    onTrial: [],
    deadEnds: [],
    records: [],
  });
  expect(view).not.toBeNull();
  expect(view!.people.map((p) => [p.id, p.status])).toEqual([
    ["deceased-legacy", "deceased"],
    ["living-legacy", "living"],
    ["unknown-legacy", null],
    ["explicit-status", "deceased"],
  ]);
  expect("living" in view!.people[0]).toBe(false);

  expect(readView(null)).toBeNull();
  expect(readView({ proband: "ann" })).toBeNull();
  expect(readView({
    proband: "ann",
    at: "2026-01-01T00:00:00Z",
    people: [{ id: 123 }],
    claims: [],
    toReview: [],
    onTrial: [],
    deadEnds: [],
    records: [],
  })).toBeNull();
});
