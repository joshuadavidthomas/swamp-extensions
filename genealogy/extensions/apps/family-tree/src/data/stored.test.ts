import { expect, test } from "bun:test";
import {
  inOrder,
  type JsonValue,
  readProfile,
  readRecord,
  readStories,
} from "./stored.ts";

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
