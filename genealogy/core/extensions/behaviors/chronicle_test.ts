import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { z } from "npm:zod@4";
import type { JsonRecord } from "../../../_shared/runtime.ts";
import { behavior as bulk } from "./bulk.ts";
import { behavior as chronicle } from "./chronicle.ts";
import { inMemory, type Runs } from "../../../_shared/in_memory.ts";
import { behavior as person } from "./person.ts";
import { behavior as record } from "./record.ts";

function family() {
  const swamp = inMemory([bulk, chronicle, person, record] as Runs[]);
  const { of, run, queries } = swamp;
  for (
    const [id, name, status] of [
      ["ann", "Ann Example", "deceased"],
      ["bob", "Bob Example", "living"],
    ] as const
  ) of("person", id).put("profile", "profile", { name, status });
  of("record", "tape").put("citation", "citation", {
    title: "A tape",
    form: "original",
  });
  const write = (args: JsonRecord) =>
    run("chronicle", "chronicle", "write", { by: "agent", ...args });
  const story = (name: string) =>
    of("chronicle", "chronicle").get(`story-${name}`);
  return { ...swamp, write, story, asked: () => queries.length };
}
const FLOOD = {
  title: "The flood",
  kind: "anecdote",
  date: "about 1903",
  place: "Exampleville, Ohio",
  people: ["ann"],
  records: ["tape"],
  body: "Ann saw the river come up.",
};

Deno.test("a story names its people and records, and they have to be on file", async () => {
  const { write, story, asked } = family();
  await write(FLOOD);
  // One question for all the people, and one for all the records.
  assertEquals(asked(), 2);
  const { at, date, place, ...rest } = story("the-flood")!;
  assertEquals(z.string().safeParse(at).success, true);
  assertEquals((date as { sort: string }).sort, "1903");
  assertEquals((place as { state: string }).state, "Ohio");
  assertEquals(rest, {
    title: "The flood",
    kind: "anecdote",
    people: ["ann"],
    records: ["tape"],
    visibility: "private",
    body: "Ann saw the river come up.",
    by: "agent",
  });
  const refused = (over: JsonRecord, says: string) =>
    assertRejects(
      () => write({ ...FLOOD, title: "Another", ...over }),
      Error,
      says,
    );
  await refused({ people: ["ann", "carl"] }, "Nobody on file is called carl");
  await refused({ records: ["tpae"] }, "No record on file is called tpae");
  await refused({ people: ["Ann Example"] }, "Give person IDs, not names.");
  await refused({ date: "that spring" }, "can't be read as a date");
  await refused({ body: undefined }, "needs a body");
  await refused({ title: "?" }, "Give the story a title");
  assertEquals(story("another"), null);
});

Deno.test("a story told again never loses the first telling", async () => {
  const { write, story } = family();
  await write(FLOOD);
  const first = story("the-flood")!;
  await assertRejects(
    () => write({ ...FLOOD, body: "It never rained." }),
    Error,
    "told differently already",
  );
  assertEquals(story("the-flood"), first);
  // More about the same one is added. What is left out stays.
  await write({ story: "the-flood", people: ["bob"] });
  const more = story("the-flood")!;
  assertEquals(more.people, ["ann", "bob"]);
  assertEquals([more.body, more.records, more.kind, more.date], [
    first.body,
    first.records,
    first.kind,
    first.date,
  ]);
  await write({ ...FLOOD, body: "It never rained.", replace: true });
  assertEquals(story("the-flood")!.body, "It never rained.");
  assertEquals(story("the-flood")!.people, ["ann"]);
});

Deno.test("a story of somebody who may be living stays private", async () => {
  const { write, story, of } = family();
  const share = (over: JsonRecord) =>
    write({ ...FLOOD, visibility: "shareable", ...over });
  await assertRejects(
    () => share({ people: ["ann", "bob"] }),
    Error,
    "It tells of bob, who may be living",
  );
  // Leaving out the ID doesn't get a name through.
  await assertRejects(
    () => share({ body: "Bob Example saw it." }),
    Error,
    "bob",
  );
  assertEquals(story("the-flood"), null);
  await share({});
  // Nor can they be added to one that is shared.
  await assertRejects(
    () => write({ story: "the-flood", people: ["bob"] }),
    Error,
    "stays private",
  );
  // Nobody has said whether this one is living.
  of("person", "cy").put("profile", "profile", { name: "Cy Example" });
  await assertRejects(
    () => share({ title: "Cy", people: ["cy"] }),
    Error,
    "who may be living",
  );
});

Deno.test("a bulk save can bring a person, their records and a story in any order", async () => {
  const { of, run, story } = family();
  await run("bulk", "bulk", "save", {
    steps: [
      {
        type: "chronicle",
        name: "chronicle",
        method: "write",
        arguments: { ...FLOOD, people: ["dee"], records: ["note"], by: "a" },
      },
      {
        type: "record",
        name: "note",
        method: "may_be_about",
        arguments: { people: ["dee"], by: "a" },
      },
      {
        type: "person",
        name: "dee",
        method: "draft",
        arguments: {
          name: "Dee Example",
          events: [{ type: "birth", date: "1880", record: "note" }],
        },
      },
      {
        type: "record",
        name: "note",
        method: "cite",
        arguments: { title: "A note", form: "original" },
      },
    ],
  });
  assertEquals(of("bulk", "bulk").get("result"), { saved: 4, failed: [] });
  assertEquals(story("the-flood")!.people, ["dee"]);
});
