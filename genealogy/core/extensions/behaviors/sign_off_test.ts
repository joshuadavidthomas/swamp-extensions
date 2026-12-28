import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import type {
  Context,
  JsonRecord,
  StoredRecord,
} from "../../../_shared/runtime.ts";
import {
  confidenceOf,
  type Decision,
  type Seen,
} from "../../../_shared/claim_rules.ts";
import { loadFile } from "../../../_shared/file.ts";
import { behavior } from "./sign_off.ts";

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

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
const item = (
  modelType: string,
  modelName: string,
  specName: string,
  attributes: JsonRecord,
): StoredRecord => ({
  modelType: `@josh/genealogy/${modelType}`,
  modelName,
  specName,
  name: specName,
  attributes,
});
const record = (name: string) => [
  item("record", name, "citation", {
    title: "A letter",
    form: "family_testimony",
  }),
  item("record", name, "reading", { reader: "a", text: "x", at: day(1) }),
];
const claim = (name: string, father: string, ...cited: string[]) => [
  item("claim", name, "proposal", {
    statement: { kind: "father", subject: `child-of-${name}`, object: father },
    reason: "r",
  }),
  ...cited.map((r) =>
    item("claim", name, "evidence", {
      record: r,
      effect: "supports",
      direct: true,
      says: "s",
      at: day(2),
    })
  ),
  item("claim", name, "case", {
    by: "judge",
    confidence: "probable",
    argument: "a",
    at: day(3),
  }),
];
const FILE = [
  ...record("letter"),
  ...record("bible"),
  ...claim("one", "abel", "letter"),
  ...claim("two", "bram", "letter"),
];
const shown = { case: day(3), letter: `supports ${day(2)} ${day(1)}` };
const both: Seen = { one: shown, two: shown };

function run(file: StoredRecord[]) {
  const saved: Decision[] = [];
  const context = mockContext({
    queryData: (predicate) =>
      Promise.resolve(
        file.filter((d) => predicate.includes(`"${d.modelType}"`)),
      ),
    writeResource: (_spec, name, data) => {
      saved.push(data as Decision);
      return Promise.resolve({ name });
    },
  });
  const { approve, send_back } = behavior.methods;
  return {
    saved,
    approve: (args: JsonRecord) =>
      approve.execute(
        approve.arguments.parse({ by: "owner", ...args }),
        context,
      ),
    sendBack: (args: JsonRecord) =>
      send_back.execute(
        send_back.arguments.parse({ by: "owner", ...args }),
        context,
      ),
  };
}

Deno.test("an approval saves what was shown", async () => {
  const { approve, saved } = run(FILE);
  await approve({ claims: ["one", "two"], seen: both });
  assertEquals(saved.map((d) => [d.claim, d.basis]), Object.entries(both));
});

Deno.test("anything changed since it was shown stops the whole batch, and is named", async () => {
  const changes = {
    "the argument": [
      ...FILE,
    ].map((d) =>
      d.modelName === "two" && d.specName === "case"
        ? { ...d, attributes: { ...d.attributes, at: day(9) } }
        : d
    ),
    // Even support he hasn't seen, which wouldn't undo an earlier approval.
    bible: [...FILE, ...claim("two", "bram", "bible").slice(1, 2)],
    letter: [
      ...FILE,
      item("record", "letter", "reading", {
        reader: "b",
        text: "y",
        at: day(9),
      }),
    ],
  };
  for (const [what, file] of Object.entries(changes)) {
    const { approve, saved } = run(file);
    const error = await assertRejects(
      () => approve({ claims: ["one", "two"], seen: both }),
      Error,
      `- two: changed since it was shown (${what}).`,
    );
    assertEquals(error.message.includes("- one:"), what === "letter");
    assertEquals(saved, []);
  }
  const { approve } = run(FILE);
  await assertRejects(
    () => approve({ claims: ["one", "two"], seen: { one: shown } }),
    Error,
    "two: it wasn't shown.",
  );
});

Deno.test("approving without seen works as before", async () => {
  const { approve, saved } = run(FILE);
  await approve({ claims: ["one"] });
  assertEquals(saved[0].basis, shown);
});

Deno.test("sending back needs no reason, but must be what was shown", async () => {
  const { sendBack, saved } = run(FILE);
  await sendBack({ claim: "one", seen: both });
  assertEquals([saved[0].decision, saved[0].reason], ["sent_back", ""]);
  await sendBack({ claim: "one", reason: "Wrong Abel" });
  assertEquals(saved[1].reason, "Wrong Abel");
  await assertRejects(
    () => sendBack({ claim: "one", seen: { one: { ...shown, case: "" } } }),
    Error,
    "one: changed since it was shown (the argument).",
  );
  assertEquals(saved.length, 2);
});

Deno.test("what the owner knows firsthand settles even a draft, until something new speaks against it", async () => {
  const draft = claim("three", "cole");
  const known = (id: string, about: JsonRecord) =>
    item("person", id, "profile", { name: id, ...about });
  const died = (date: string) => ({ events: [{ type: "death", date }] });
  const file = [
    ...FILE,
    ...draft.filter((d) => d.specName !== "case"),
    known("abel", died("about 2001")),
    known("child-of-one", { status: "living" }),
    known("cole", died("3 May 1969")),
    known("child-of-three", died("2010")),
    known("bram", died("1849")),
    known("child-of-two", { status: "living" }),
  ];
  await assertRejects(() => run(file).approve({ claims: ["three"] }));

  const { approve, saved } = run(file);
  await assertRejects(
    () => run(file).approve({ claims: ["one", "two"], firsthand: true }),
    Error,
    "- two: this is too long ago",
  );
  await approve({ claims: ["one", "three"], firsthand: true });
  const stand = async (...later: StoredRecord[]) => {
    const context = mockContext({
      queryData: (predicate) =>
        Promise.resolve(
          [
            ...file,
            ...saved.map((d) =>
              item("sign-off", "sign-off", "decision", { ...d, at: day(5) })
            ),
            ...later,
          ].filter((d) => predicate.includes(`"${d.modelType}"`)),
        ),
    });
    return (await loadFile(context)).claims
      .filter((c) => c.name !== "two")
      .map((c) => `${c.name} ${c.status} ${confidenceOf(c)}`);
  };
  const settled = ["one signed_off proven", "three signed_off proven"];
  assertEquals(await stand(), settled);
  const evidence = claim("one", "abel", "bible")[1];
  assertEquals(await stand(evidence), settled);
  const against = {
    ...evidence,
    attributes: { ...evidence.attributes, effect: "contradicts" },
  };
  assertEquals(await stand(against), [
    "one changed proven",
    "three signed_off proven",
  ]);
});
