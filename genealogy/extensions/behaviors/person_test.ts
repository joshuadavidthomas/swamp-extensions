import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { inMemory, type Runs } from "./_lib/in_memory.ts";
import type { Context, JsonRecord } from "./_lib/runtime.ts";
import { behavior } from "./person.ts";

function mockContext(overrides: Partial<Context> = {}): Context {
  const unused = () => {
    throw new Error("unused in test");
  };
  return {
    globalArgs: {},
    definition: { name: "test" },
    signal: new AbortController().signal,
    repoDir: "",
    extensionFile: unused,
    readResource: () => Promise.resolve(null),
    writeResource: (_spec, name) => Promise.resolve({ name }),
    createFileWriter: unused,
    readModelData: () => Promise.resolve([]),
    queryData: () => Promise.resolve([]),
    dataRepository: { getContent: () => Promise.resolve(null) },
    runModel: () => Promise.resolve({ ok: true, resources: [] }),
    ...overrides,
  };
}

Deno.test("a correction noted again keeps what the owner said about it", async () => {
  const saved = new Map<string, JsonRecord>();
  const context = mockContext({
    readResource: (name) => Promise.resolve(saved.get(name) ?? null),
    writeResource: (_spec, name, data) => {
      saved.set(name, data);
      return Promise.resolve({ name });
    },
  });
  const { note_correction, mark_correction } = behavior.methods;
  const mistake = {
    site: "Example Graves",
    url: `https://graves.example/${"long-".repeat(30)}1`,
    about: "First name",
    says: "Anne",
    shouldSay: "Ann",
    because: "Her own signature",
    by: "x",
  };
  await note_correction.execute(mistake, context);
  const [name] = [...saved.keys()];
  assertEquals(saved.get(name)?.status, "open");

  await mark_correction.execute(
    { correction: name, status: "reported" },
    context,
  );
  await note_correction.execute(
    { ...mistake, because: "Her signature and her stone" },
    context,
  );
  assertEquals(saved.size, 1);
  assertEquals(saved.get(name)?.status, "reported");
  assertEquals(saved.get(name)?.because, "Her signature and her stone");

  // Another mistake on that page, and the same one on another page.
  await note_correction.execute({ ...mistake, about: "Death date" }, context);
  await note_correction.execute(
    { ...mistake, url: `${mistake.url}2` },
    context,
  );
  assertEquals(saved.size, 3);
  await assertRejects(() =>
    mark_correction.execute({ correction: "profile", status: "fixed" }, context)
  );
});

function family() {
  const swamp = inMemory([behavior] as Runs[]);
  const { of, run, queries } = swamp;
  of("person", "bob").put("profile", "profile", { name: "Bob", living: true });
  of("person", "ruth").put("profile", "profile", {
    name: "Ruth",
    living: false,
  });
  of("record", "will").put("citation", "citation", {
    title: "A will",
    form: "image",
  });
  of("record", "will").put("name", "name-1", { id: "will#m1", name: "Cy" });
  of("record", "will").put("name", "name-2", {
    id: "will#m2",
    name: "Dee",
    living: true,
  });
  const draft = (over: JsonRecord) =>
    run("person", "ann", "draft", { name: "Ann Example", ...over });
  const event = (over: JsonRecord) =>
    draft({ events: [{ type: "marriage", ...over }] });
  const saved = () => of("person", "ann").get("profile");
  return { of, draft, event, saved, queries };
}

Deno.test("an event's records and people have to be on file", async () => {
  const { draft, event, saved, queries } = family();
  const refused = (over: JsonRecord, says: string) =>
    assertRejects(() => event(over), Error, says);
  const who = (over: JsonRecord) => ({
    participants: [{ role: "witness", ...over }],
  });
  await refused({ record: "wil" }, "No record on file is called wil.");
  await refused({ records: ["will", "deed"] }, "called deed.");
  await refused(who({ person: "ruht" }), "Nobody on file is called ruht.");
  await refused(who({ nameRef: "will#m9" }), "lists the name will#m9");
  await refused(who({ nameRef: "deed#m1" }), "called deed.");
  await refused({ date: "1913 or 1915" }, "can't be read as a date");
  await refused({ type: "ballooning" }, "There is no event type");
  assertEquals(saved(), null);

  // Their own ID needs no profile first, and one question asks about everyone.
  const asked = queries.length;
  await event({
    date: "27 April 1912",
    record: "will",
    participants: [
      { person: "ann", role: "bride" },
      { person: "ruth", role: "witness" },
      { nameRef: "will#m1", role: "witness" },
    ],
  });
  assertEquals(queries.length, asked + 2);
  const [marriage] = saved()!.events as Record<string, unknown[]>[];
  assertEquals([marriage.records, marriage.participants.length], [["will"], 3]);
  // What doesn't mention them asks nothing.
  await draft({ sex: "female" });
  assertEquals(queries.length, asked + 2);
});

Deno.test("a second story is refused, and the first one stays", async () => {
  const { draft, saved } = family();
  await draft({ story: "She kept bees." });
  await assertRejects(
    () => draft({ story: "She kept hens.", sex: "female" }),
    Error,
    "a different story already",
  );
  assertEquals([saved()!.story, saved()!.sex], ["She kept bees.", "unknown"]);
  await draft({ story: "She kept bees.", sex: "female" });
  await draft({ story: "" });
  assertEquals([saved()!.story, saved()!.sex], ["She kept bees.", "female"]);
  await draft({ story: "She kept hens.", replace: true });
  assertEquals([saved()!.story, saved()!.sex], ["She kept hens.", "unknown"]);
});

Deno.test("nobody is shared whose events name the living", async () => {
  const { draft, event, saved } = family();
  await event({ participants: [{ person: "bob", role: "witness" }] });
  await assertRejects(
    () => draft({ visibility: "shareable" }),
    Error,
    "name bob, who may be living",
  );
  assertEquals(saved()!.visibility, "private");
  const wedding = (participant: JsonRecord) =>
    draft({
      replace: true,
      visibility: "shareable",
      events: [{
        type: "marriage",
        participants: [{ role: "witness", ...participant }],
      }],
    });
  await assertRejects(() => wedding({ nameRef: "will#m2" }), Error, "will#m2");
  await wedding({ person: "ruth" });
  assertEquals(saved()!.visibility, "shareable");
});

Deno.test("an old profile takes a new draft, and nothing saved is lost", async () => {
  const { of, draft, saved } = family();
  of("person", "ann").put("profile", "profile", {
    name: "Ann Example",
    variants: ["Anna"],
    sex: "female",
    living: false,
    visibility: "private",
    events: [
      { type: "birth", date: "by 1880", record: "gone" },
      { type: "church", date: "1913 or 1915", place: "", note: "Joined" },
    ],
    story: "Kept",
  });
  await draft({ events: [{ type: "birth", date: "by 1880", record: "will" }] });
  const { events, ...rest } = saved() as { events: JsonRecord[] };
  assertEquals(rest as unknown, {
    name: "Ann Example",
    variants: ["Anna"],
    sex: "female",
    living: false,
    visibility: "private",
    story: "Kept",
  });
  // An old link to a record that is gone doesn't stop anybody.
  assertEquals(events.map((e) => [e.type, e.label, e.records, e.note]), [
    ["birth", undefined, ["gone", "will"], undefined],
    ["other", "church", [], "Joined"],
  ]);
});
