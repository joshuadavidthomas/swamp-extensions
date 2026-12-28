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
  readProfile([
    item("profile", {
      name: "Ann Example",
      status: "deceased",
      events: saved,
    }),
  ])!.events!;
const typed = (raw: string, sort: string, year: number) => ({
  raw,
  kind: "exact",
  sort,
  start: { year },
});

test("events decode canonical structured dates, places, and record lists", () => {
  const [birth] = events({
    type: "birth",
    date: typed("1912-04-27", "1912-04-27", 1912),
    place: { raw: "Ohio", parts: ["Ohio"], state: "Ohio" },
    records: ["bible", "bible"],
    participants: [],
  });
  expect(birth).toEqual({
    type: "birth",
    label: undefined,
    date: "1912-04-27",
    sort: "1912-04-27",
    years: [1912],
    place: "Ohio",
    note: undefined,
    records: ["bible"],
    participants: [],
  });
  // Plain-string dates/places and single `record` fields are not decoded.
  const [legacy] = events({
    type: "birth",
    date: "1912-04-27",
    place: "Ohio",
    record: "bible",
  });
  expect(legacy).toMatchObject({
    type: "birth",
    date: undefined,
    place: undefined,
    records: [],
  });
  for (const odd of [null, 3, {}, { date: 3, place: [], records: "x" }]) {
    expect(events(odd)[0]).toMatchObject({ type: "event", records: [] });
  }
  expect(
    readProfile([item("profile", { name: "Ann", status: "deceased" })])!.events,
  ).toEqual([]);
});

test("readProfile reads canonical status directly and fails safe to living", () => {
  expect(
    readProfile([item("profile", { name: "Ann", status: "deceased" })])!.status,
  ).toBe("deceased");
  expect(
    readProfile([item("profile", { name: "Ann", status: "living" })])!.status,
  ).toBe("living");
  expect(
    readProfile([item("profile", { name: "Ann", living: false })])!.status,
  ).toBe("living");
});

test("a timeline goes by date, and what has none comes last", () => {
  const dates = [
    { raw: "about 1900", kind: "about", sort: "1900", start: { year: 1900 } },
    undefined,
    typed("May 1880", "1880-05", 1880),
    typed("1880-02-01", "1880-02-01", 1880),
    { raw: "undated stone", kind: "phrase" },
  ];
  expect(
    inOrder(events(...dates.map((date) => ({ type: "census", date }))))
      .map((e) => e.date),
  ).toEqual(["1880-02-01", "May 1880", "about 1900", undefined, "undated stone"]);
});

test("a citation reads structured date and place objects in their own words", () => {
  const read = (date: JsonValue, place: JsonValue) =>
    readRecord("will", [
      item("citation", { title: "A will", form: "image", date, place }),
    ]).citation!;
  const structured = read(
    typed("May 1880", "1880-05", 1880),
    { raw: "Ohio", parts: ["Ohio"] },
  );
  expect([structured.date, structured.place]).toEqual(["May 1880", "Ohio"]);
  expect([
    read({ raw: "" }, { raw: "" }).date,
    read("May 1880", "Ohio").date,
    read("May 1880", "Ohio").place,
    read(undefined, null).place,
  ]).toEqual([undefined, undefined, undefined, undefined]);
});

test("stories are read in order, whatever is missing", () => {
  const stories = readStories([
    item(
      "story",
      { title: "Later", body: "b", date: typed("1920", "1920", 1920) },
      "story-later",
    ),
    item(
      "story",
      { title: "Flood", date: typed("1903", "1903", 1903) },
      "story-flood",
    ),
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

  // Changing citation part also invalidates all old readings and the old settlement,
  // and adding a fresh reading never resurrects the obsolete settlement.
  const scanP1 = item(
    "scanInfo",
    { file: "p1.jpg", sha256: "aaa", read: true, at: "2026-01-01T00:00:00Z" },
    "info-p1",
  );
  const oldReading = item(
    "reading",
    {
      reader: "reader-1 (m)",
      text: "Old lines 1-10",
      at: "2026-01-02T00:00:00Z",
      basis: { scans: ["aaa"], part: "lines 1-10", disputeAt: null },
    },
    "reading-1",
  );
  const freshReading = item(
    "reading",
    {
      reader: "reader-2 (m)",
      text: "Fresh lines 20-30",
      at: "2026-01-05T00:00:00Z",
      basis: { scans: ["aaa"], part: "lines 20-30", disputeAt: null },
    },
    "reading-2",
  );
  const oldSettlement = item("settlement", {
    by: "owner",
    differences: "none",
    text: "Old settled text",
    at: "2026-01-03T00:00:00Z",
  });
  const partCitation = item("citation", {
    title: "Will",
    form: "image",
    part: "lines 20-30",
    partChangedAt: "2026-01-04T00:00:00Z",
  });

  const partChanged = readRecord("will", [
    partCitation,
    scanP1,
    oldReading,
    oldSettlement,
  ]);
  expect(partChanged.readings).toEqual([]);
  expect(partChanged.settlement).toBeNull();

  // Adding a fresh reading after partChangedAt never resurrects a legacy settlement.
  const withFreshByTimestamp = readRecord("will", [
    partCitation,
    scanP1,
    oldReading,
    oldSettlement,
    freshReading,
  ]);
  expect(withFreshByTimestamp.readings.map((r) => r.text)).toEqual([
    "Fresh lines 20-30",
  ]);
  expect(withFreshByTimestamp.settlement).toBeNull();

  // Even without partChangedAt, settlement.basis mismatch blocks resurrection.
  const withFreshByBasis = readRecord("will", [
    item("citation", { title: "Will", form: "image", part: "lines 20-30" }),
    scanP1,
    item("settlement", {
      by: "owner",
      differences: "none",
      text: "Old settled text",
      basis: { scans: ["aaa"], part: "lines 1-10", disputeAt: null },
      at: "2026-01-03T00:00:00Z",
    }),
    freshReading,
  ]);
  expect(withFreshByBasis.readings.map((r) => r.text)).toEqual([
    "Fresh lines 20-30",
  ]);
  expect(withFreshByBasis.settlement).toBeNull();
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

test("readView validates views and requires canonical person status", () => {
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
    probands: ["ann"],
    at: "2026-01-01T00:00:00Z",
    people: [
      { ...basePerson, id: "deceased-person", status: "deceased" },
      { ...basePerson, id: "living-person", status: "living" },
      { ...basePerson, id: "unprofiled-person", status: null },
    ],
    claims: [{
      claim: "c1",
      says: "Ann is Bob's mother",
      kind: "mother",
      subject: "bob",
      object: "ann",
      status: "draft",
      why: ["reason 1"],
      whyTruncated: true,
      supports: [],
      contradicts: [],
    }],
    toReview: [],
    onTrial: [],
    deadEnds: [],
    records: [],
  });
  expect(view).not.toBeNull();
  expect(view!.claims[0].whyTruncated).toBe(true);
  expect(view!.people.map((p) => [p.id, p.status])).toEqual([
    ["deceased-person", "deceased"],
    ["living-person", "living"],
    ["unprofiled-person", null],
  ]);

  expect(readView({
    proband: "ann",
    at: "2026-01-01T00:00:00Z",
    people: [{ ...basePerson, id: "legacy-only", living: false }],
    claims: [],
    toReview: [],
    onTrial: [],
    deadEnds: [],
    records: [],
  })).toBeNull();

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
