import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import type { JsonRecord } from "../../../_shared/runtime.ts";
import {
  addEvent,
  EventInput,
  EventType,
  inOrder,
  titleOf,
} from "../../../_shared/domain/events.ts";
import { decodeStoredEvent } from "../../../_shared/storage.ts";

const given = (e: JsonRecord) => EventInput.parse(e);
const problem = (e: JsonRecord) =>
  EventInput.safeParse(e).error?.issues[0].message ?? "";

Deno.test("an old event type becomes one on the list, and its words stay", () => {
  const typed = (type: string) => {
    const e = decodeStoredEvent({ type });
    return [e.type, e.label];
  };
  for (const type of EventType.options) {
    assertEquals(typed(type), [type, undefined]);
  }
  assertEquals(typed("draft registration"), ["military", "draft registration"]);
  assertEquals(typed("Christening"), ["baptism", "Christening"]);
  assertEquals(typed("will"), ["probate", "will"]);
  assertEquals(typed("church"), ["other", "church"]);
  // One nobody thought of is kept as it is. Only an agent is asked for another.
  assertEquals(typed("ballooning"), ["other", "ballooning"]);
  assertStringIncludes(problem({ type: "ballooning" }), "birth, baptism");
  assertEquals(
    given({ type: "other", label: "ballooning" }).label,
    "ballooning",
  );
  assertEquals(given({ type: "will" }).type, "probate");
  // Words that every object answers to are no alias.
  assertEquals(typed("constructor"), ["other", "constructor"]);
});

Deno.test("a stored event decodes cleanly, and EventInput normalizes singular record", () => {
  const stored = {
    type: "birth",
    date: "about 1820",
    place: "Ohio",
    records: ["bible"],
  };
  const read = decodeStoredEvent(stored);
  assertEquals([read.records, read.participants], [["bible"], []]);
  assertEquals("record" in read, false);
  assertEquals(decodeStoredEvent(JSON.parse(JSON.stringify(read))), read);
  assertEquals(
    given({
      type: "birth",
      date: "about 1820",
      place: "Ohio",
      record: "bible",
    }),
    read,
  );
  for (
    const odd of [
      null,
      3,
      {},
      { type: 3, date: {}, place: [], records: "x", participants: [{}, 3] },
    ]
  ) {
    const { type, label, records, participants } = decodeStoredEvent(odd);
    assertEquals([type, label, records, participants], [
      "other",
      "event",
      [],
      [],
    ]);
  }
});

Deno.test("participants need a role and somebody, and a birth lasts no years", () => {
  const event = (participant: JsonRecord) =>
    problem({ type: "marriage", participants: [participant] });
  assertEquals(event({ person: "ann", role: "bride" }), "");
  assertEquals(event({ nameRef: "bible#m2", role: "witness" }), "");
  assertEquals(event({ role: "witness" }), "Give a person or a nameRef.");
  assertEquals(event({ person: "ann" }) !== "", true);
  assertStringIncludes(
    event({ nameRef: "Ann Example", role: "witness" }),
    "will-1820#m1",
  );
  assertEquals(event({ person: "Ann Example", role: "x" }) !== "", true);
  assertStringIncludes(
    problem({ type: "birth", date: "1840 to 1845" }),
    "between 1840 and 1845",
  );
  assertEquals(problem({ type: "residence", date: "1840 to 1845" }), "");
  // One already saved is read all the same.
  assertEquals(
    decodeStoredEvent({ type: "birth", date: "1840 to 1845" }).date?.kind,
    "from_to",
  );
});

Deno.test("the same event given twice is one, with all its records", () => {
  const add = (...events: JsonRecord[]) =>
    events.map(decodeStoredEvent).reduce(addEvent, []);
  const birth = { type: "birth", date: "27 April 1912", place: "Ohio" };
  // With the date written another way, records still combine onto one event.
  const [only, ...rest] = add(
    { ...birth, records: ["bible"] },
    { ...birth, date: "1912-04-27", records: ["stone"] },
    { ...birth, records: ["bible", "stone"] },
    { type: "birth" },
  );
  assertEquals(rest, []);
  assertEquals(only.records, ["bible", "stone"]);
  assertEquals(only.date?.raw, "27 April 1912");
  // More about the same event takes its place. Something else stands beside it.
  const [fuller, other] = add(
    { type: "birth", date: "1912" },
    { type: "birth", date: "1912", place: "Ohio", records: ["bible"] },
    { type: "birth", date: "1913", records: ["stone"] },
  );
  assertEquals([fuller.place?.raw, fuller.records], ["Ohio", ["bible"]]);
  assertEquals(other.date?.raw, "1913");
  // Two undated events could be any two days.
  assertEquals(
    add(
      { type: "residence", records: ["a"] },
      { type: "residence", records: ["b"] },
    ).length,
    2,
  );
});

Deno.test("a timeline goes by date, and what has none comes last", () => {
  const dates = ["1900", undefined, "May 1880", "by 1870", "1913 or 1915"];
  assertEquals(
    inOrder(dates.map((date) => decodeStoredEvent({ type: "census", date })))
      .map((e) => e.date?.raw),
    ["by 1870", "May 1880", "1900", "1913 or 1915", undefined],
  );
  assertEquals(
    titleOf(decodeStoredEvent({ type: "draft registration" })),
    "draft registration",
  );
  assertEquals(titleOf(decodeStoredEvent({ type: "birth" })), "birth");
});
