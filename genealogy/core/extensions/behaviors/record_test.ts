import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.15";
import { z } from "npm:zod@4";
import { behavior } from "./record.ts";
import { independentOriginals, wholeOf } from "../../../_shared/claim_rules.ts";
import {
  autoSettlement,
  currentReadings,
  currentSettlement,
  readingBasisOf,
} from "../../../_shared/record_rules.ts";
import type { Context, JsonRecord } from "../../../_shared/runtime.ts";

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

const JPG = [0xff, 0xd8, 0xff];
const bytes = (...rest: number[]) => new Uint8Array([...JPG, ...rest]);

/** A record that remembers what was written to it. */
function fake(
  downloads: Record<string, Uint8Array<ArrayBuffer>> = {},
  people = ["ann-example"],
) {
  const stored = new Map<string, JsonRecord>();
  const files = new Map<string, Uint8Array>();
  const context = mockContext({
    readResource: (name) => Promise.resolve(stored.get(name) ?? null),
    writeResource: (_, name, data) => {
      stored.set(name, data);
      return Promise.resolve({ name });
    },
    definition: { name: "will" },
    readModelData: () => Promise.resolve([]),
    createFileWriter: (_, name) => ({
      writeAll: (content) => {
        files.set(name, content);
        return Promise.resolve({ name });
      },
      writeText: () => {
        throw new Error("unused in test");
      },
    }),
    queryData: (q) =>
      Promise.resolve(
        people.filter((p) => q.includes(`"${p}"`))
          .map((modelName) => ({
            name: "profile",
            modelType: "@josh/genealogy/person",
            modelName,
            specName: "profile",
            attributes: {},
          })),
      ),
    dataRepository: {
      getContent: (type, _, name) =>
        Promise.resolve(downloads[`${type} ${name}`] ?? null),
    },
  });
  const attach = (args: JsonRecord) =>
    behavior.methods.attach.execute(
      behavior.methods.attach.arguments.parse(args),
      context,
    );
  const mayBeAbout = (args: JsonRecord) =>
    behavior.methods.may_be_about.execute(
      behavior.methods.may_be_about.arguments.parse(args),
      context,
    );
  const cite = (args: JsonRecord) =>
    behavior.methods.cite.execute(
      behavior.methods.cite.arguments.parse(args),
      context,
    );
  return { attach, cite, mayBeAbout, stored, files, context };
}

Deno.test("a working copy never replaces the scan it came from", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/cropped`);
    await Deno.writeFile(`${dir}/page.jpg`, bytes(1));
    await Deno.writeFile(`${dir}/cropped/page.jpg`, bytes(2));
    await Deno.writeTextFile(`${dir}/error.jpg`, "<!DOCTYPE HTML>");
    const { attach, stored, files } = fake();
    await attach({ path: `${dir}/page.jpg` });
    await attach({ path: `${dir}/cropped/page.jpg`, workingCopy: "cropped" });
    assertEquals(files.get("scan-page.jpg"), bytes(1));
    assertEquals(files.get("working-scan-page.jpg"), bytes(2));
    assertEquals([...stored.keys()], ["info-page.jpg", "working-page.jpg"]);
    // Nor does another scan that happens to share its name.
    await assertRejects(
      () => attach({ path: `${dir}/cropped/page.jpg` }),
      Error,
      "already stored",
    );
    await assertRejects(
      () => attach({ path: `${dir}/error.jpg` }),
      Error,
      "not a picture",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a download is filed from Swamp's copy, not the Downloads folder", async () => {
  const { attach, files, stored } = fake({
    "@josh/genealogy/fold3 scan-12-3": bytes(7),
  });
  await attach({ download: { site: "fold3", id: "12/3" } });
  assertEquals(files.get("scan-fold3-12-3.jpg"), bytes(7));
  assertEquals(stored.get("info-fold3-12-3.jpg")?.addedFrom, "fold3 12/3");
  await assertRejects(
    () => attach({ download: { site: "fold3", id: "9" } }),
    Error,
    "no saved file",
  );
});

Deno.test("who a record may be about is kept beside the citation, with who said so", async () => {
  const { mayBeAbout, stored } = fake();
  const said = { people: ["ann-example", "ann-example"], by: "me" };
  await assertRejects(() => mayBeAbout(said), Error, "Cite the record");
  const citation = { title: "A will", form: "image" };
  stored.set("citation", citation);
  await mayBeAbout(said);
  const { at, ...rest } = stored.get("may-be-about")!;
  assertEquals(rest, { people: ["ann-example"], by: "me" });
  assertEquals(z.string().safeParse(at).success, true);
  assertEquals(stored.get("citation"), citation);
  // A later answer stands instead, even that it is nobody.
  await mayBeAbout({ people: [], by: "me" });
  assertEquals(stored.get("may-be-about")!.people, []);
  assertEquals(
    behavior.methods.may_be_about.arguments
      .safeParse({ people: ["Ann Example"], by: "me" }).success,
    false,
  );
});

Deno.test("a record can't be said to be about somebody who isn't on file", async () => {
  const { mayBeAbout, stored } = fake();
  stored.set("citation", { title: "A will", form: "image" });
  await assertRejects(
    () => mayBeAbout({ people: ["ann-example", "ann-exmaple"], by: "me" }),
    Error,
    "Nobody on file is called ann-exmaple.",
  );
  assertEquals(stored.has("may-be-about"), false);
  // The desk files a download that somebody waited for, whoever it names.
  await mayBeAbout({ people: ["ann-exmaple"], by: "me", evenIfUnknown: true });
  assertEquals(stored.get("may-be-about")!.people, ["ann-exmaple"]);
  assertEquals("evenIfUnknown" in stored.get("may-be-about")!, false);
});

Deno.test("a citation keeps its words, and says what the document is", async () => {
  const { cite, stored } = fake();
  const said = { title: "Ann Example dies", form: "image" };
  await cite({
    ...said,
    date: "by 2 October 1952",
    place: "Exampleville, Example County, Ohio",
    category: "obituary",
    tags: ["article", "photo", "poem"],
    summary: "Names her parents and three brothers.",
  });
  const { date, place, category, tags } = z.object({
    date: z.object({ raw: z.string(), kind: z.string(), sort: z.string() }),
    place: z.object({ county: z.string(), state: z.string() }),
    category: z.string(),
    tags: z.array(z.string()),
  }).parse(stored.get("citation"));
  assertEquals([date.raw, date.kind, date.sort], [
    "by 2 October 1952",
    "by",
    "1952-10-02",
  ]);
  assertEquals([place.county, place.state], ["Example County", "Ohio"]);
  assertEquals([category, tags], ["obituary", ["article", "photo", "poem"]]);

  const problem = (over: JsonRecord) =>
    behavior.methods.cite.arguments.safeParse({ ...said, ...over }).error
      ?.issues[0].message ?? "";
  // The error gives a way to write it, and a way to keep words that aren't one.
  assertStringIncludes(problem({ date: "1913 or 1915" }), "about 1820");
  assertStringIncludes(
    problem({ date: "1913 or 1915" }),
    `{"raw":"1913 or 1915","kind":"phrase"}`,
  );
  assertStringIncludes(problem({ date: "31 June 1901" }), "31 June 1901");
  assertStringIncludes(problem({ place: "Ohio; Iowa" }), "isn't one place");
  assertEquals(problem({ category: "newspaper" }) !== "", true);
  assertEquals(problem({ summary: "x".repeat(301) }) !== "", true);
  assertEquals(problem({ date: { raw: "1913 or 1915", kind: "phrase" } }), "");
  assertEquals(problem({ date: "", place: "" }), "");
});

Deno.test("auto-settle compares only independent, current readings and preserves the original", async () => {
  const text = "“O’Neil” mar-\r\n  ried Ann, 1891";
  const second = '"O\'Neil" married  Ann,\n1891';
  const a = { reader: "reader-1 (claude)", at: "2", blind: true, text };
  const b = { reader: "reader-2 (gpt)", at: "3", blind: true, text: second };
  const row = (specName: string, attributes: JsonRecord) => ({
    name: specName,
    modelType: behavior.type,
    modelName: "will",
    specName,
    attributes,
  });
  const pair = (over = {}, first = {}) => [
    row("citation", { form: "image", title: "Marriage" }),
    row("scanInfo", { at: "1" }),
    row("reading", { ...b, ...over }),
    row("reading", { ...a, ...first }),
  ];
  const agreed = autoSettlement(pair())!;
  assertEquals([agreed.text, agreed.by], [text, "auto-settle"]);
  assertEquals(autoSettlement(pair({ text }))?.text, text);
  for (
    const labeled of [
      "[Page Six]\n" + second,
      "[Page 1]\r\n\r\n" + second,
      second + "\n Page 2 ",
      "[PAGE 1 — Header]\n" + second + "\n[Page 2]",
    ]
  ) {
    assertEquals(autoSettlement(pair({ text: labeled })), {
      by: "auto-settle",
      text: labeled,
      differences:
        "Exact unanimous match across two blind readings (minor header/whitespace formatting only); zero unclear flags.",
    });
    assertEquals(autoSettlement(pair({}, { text: labeled }))?.text, labeled);
  }
  for (
    const changed of [
      "[Page Six]\n" + second.replace("Ann", "Ana"),
      "[Page Six]\n" + second.replace("1891", "1897"),
      "[Page 1 — Ann, 1891]\n" + second,
      "[Page Six] [?]\n" + second,
      second.replace("Ann", "\n[Page 1]\nAnn"),
    ]
  ) assertEquals(autoSettlement(pair({ text: changed })), null);
  for (
    const over of [
      { text: second.replace("Ann", "Ana") },
      { text: second.replace("1891", "1897") },
      { text: second.replace("Ann", "ann") },
      { text: second.replace("Ann", "Ánn") },
      { text: second.replace("1891", "18 91") },
      { text: second.replace(",", ".") },
      { reader: a.reader },
      { reader: "reader-1 (gemini)" },
      { reader: "reader-2 (claude-sonnet)" },
      { hard: true },
      { unclear: ["Ann"] },
      { blind: false },
    ]
  ) assertEquals(autoSettlement(pair(over)), null);
  for (const bad of ["Ann [?]", "Ann [illegible]", "[Page 1]", "   "]) {
    assertEquals(autoSettlement(pair({ text: bad }, { text: bad })), null);
  }
  for (
    const extra of [
      row("reading", { ...a, reader: "third" }),
      row("dispute", { at: "2" }),
      row("scanInfo", { at: "4" }),
      row("settlement", {
        by: "owner",
        differences: "none",
        text: "x",
        at: "4",
      }),
    ]
  ) assertEquals(autoSettlement([...pair(), extra]), null);

  const { stored, context } = fake();
  context.readModelData = () => Promise.resolve(pair({ hard: true }));
  await behavior.methods.settle.execute(agreed, context);
  assertEquals(stored.has("settlement"), false);
  context.readModelData = () => Promise.resolve(pair());
  await behavior.methods.settle.execute(agreed, context);
  assertEquals(stored.get("settlement")?.text, text);
});

Deno.test("record.read rejects a reading whose evidence basis changed while reading was in flight", async () => {
  const { stored, context } = fake();
  stored.set("citation", { title: "Will", form: "image" });
  const initialData = [
    {
      name: "citation",
      modelType: behavior.type,
      modelName: "will",
      specName: "citation",
      attributes: { title: "Will", form: "image" },
    },
    {
      name: "info-p1.jpg",
      modelType: behavior.type,
      modelName: "will",
      specName: "scanInfo",
      attributes: { file: "p1.jpg", sha256: "aaa", read: true, at: "1" },
    },
  ];
  const capturedBasis = readingBasisOf(initialData);
  // A second page arrives before the reader finishes saving its transcription.
  const updatedData = [
    ...initialData,
    {
      name: "info-p2.jpg",
      modelType: behavior.type,
      modelName: "will",
      specName: "scanInfo",
      attributes: { file: "p2.jpg", sha256: "bbb", read: true, at: "2" },
    },
  ];
  context.readModelData = () => Promise.resolve(updatedData);
  await assertRejects(
    () =>
      behavior.methods.read.execute(
        behavior.methods.read.arguments.parse({
          reader: "reader-1 (m)",
          text: "Only saw page 1",
          blind: true,
          basis: capturedBasis,
        }),
        context,
      ),
    Error,
    "changed while it was being read",
  );
  assertEquals(stored.has("reading-reader-1-m"), false);

  // Reading with the current basis succeeds.
  await behavior.methods.read.execute(
    behavior.methods.read.arguments.parse({
      reader: "reader-1 (m)",
      text: "Saw both pages",
      blind: true,
      basis: readingBasisOf(updatedData),
    }),
    context,
  );
  assertEquals(stored.get("reading-reader-1-m")?.text, "Saw both pages");
});

Deno.test("cyclic copyOf/partOf links are rejected on cite and collapse to one original in wholeOf", async () => {
  const { cite, context } = fake();
  // Direct self-reference is rejected.
  await assertRejects(
    () => cite({ title: "Will", form: "image", copyOf: "will" }),
    Error,
    "cannot be a copy or part of itself",
  );
  // Two-node cycle A -> B -> A is rejected on cite.
  context.queryData = () =>
    Promise.resolve([{
      name: "citation",
      modelType: behavior.type,
      modelName: "other-will",
      specName: "citation",
      attributes: { title: "Other", form: "image", copyOf: "will" },
    }]);
  await assertRejects(
    () => cite({ title: "Will", form: "image", copyOf: "other-will" }),
    Error,
    "Cyclic copyOf/partOf link",
  );
  // Legacy cyclic data collapses to a single canonical original ID.
  const cyclicRecords = new Map([
    ["rec-a", {
      form: "image" as const,
      copyOf: "rec-b",
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-b", {
      form: "image" as const,
      copyOf: "rec-a",
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
  ]);
  assertEquals(
    wholeOf("rec-a", cyclicRecords),
    wholeOf("rec-b", cyclicRecords),
  );
  assertEquals(
    new Set([
      wholeOf("rec-a", cyclicRecords),
      wholeOf("rec-b", cyclicRecords),
    ]).size,
    1,
  );

  // Setting both copyOf and partOf on one citation is refused.
  assertEquals(
    behavior.methods.cite.arguments.safeParse({
      title: "Will",
      form: "image",
      copyOf: "rec-x",
      partOf: "rec-b",
    }).success,
    false,
  );
  // Dual-link cyclic legacy data (A {copyOf: X, partOf: B}, B {copyOf: Y, partOf: A})
  // also collapses to one canonical original ID.
  const dualCyclic = new Map([
    ["rec-a", {
      form: "image" as const,
      copyOf: "rec-x",
      partOf: "rec-b",
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-b", {
      form: "image" as const,
      copyOf: "rec-y",
      partOf: "rec-a",
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-x", {
      form: "image" as const,
      copyOf: null,
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-y", {
      form: "image" as const,
      copyOf: null,
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
  ]);
  assertEquals(
    wholeOf("rec-a", dualCyclic),
    wholeOf("rec-b", dualCyclic),
  );
  assertEquals(
    new Set([wholeOf("rec-a", dualCyclic), wholeOf("rec-b", dualCyclic)]).size,
    1,
  );
  // A legacy record with {copyOf: rec-x, partOf: rec-z} cited alongside rec-z
  // shares reachable ancestor rec-z and counts as 1 independent original.
  const dualShared = new Map([
    ["rec-a", {
      form: "image" as const,
      copyOf: "rec-x",
      partOf: "rec-z",
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-x", {
      form: "image" as const,
      copyOf: null,
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
    ["rec-z", {
      form: "image" as const,
      copyOf: null,
      partOf: null,
      findable: true,
      problem: null,
      changedAt: "",
    }],
  ]);
  assertEquals(independentOriginals(["rec-a", "rec-z"], dualShared), 1);
  assertEquals(independentOriginals(["rec-x", "rec-z"], dualShared), 2);
});

Deno.test("changing citation part invalidates both readings and the old settlement", () => {
  const rec = (specName: string, attributes: JsonRecord, name = specName) => ({
    name,
    modelType: behavior.type,
    modelName: "will",
    specName,
    attributes,
  });
  const afterPartEdit = [
    rec("citation", { title: "Will", form: "image", part: "lines 20-30" }),
    rec("scanInfo", { file: "p1.jpg", sha256: "aaa", read: true, at: "1" }),
    rec("reading", {
      reader: "reader-1 (m)",
      text: "Old lines 1-10",
      blind: true,
      at: "2",
      basis: { scans: ["aaa"], part: "lines 1-10", disputeAt: null },
    }, "reading-1"),
    rec("settlement", {
      by: "owner",
      differences: "none",
      text: "Old settled text",
      at: "3",
    }),
  ];
  assertEquals(currentSettlement(afterPartEdit), null);
});

Deno.test("manual readings and settlements stamp basis and part changes never resurrect old settlements", async () => {
  const resources = new Map<string, { specName: string; data: JsonRecord }>();
  const asRows = () =>
    [...resources.entries()].map(([name, { specName, data }]) => ({
      name,
      modelType: behavior.type,
      modelName: "will",
      specName,
      attributes: data,
    }));
  const context = mockContext({
    definition: { name: "will" },
    readResource: (name) => Promise.resolve(resources.get(name)?.data ?? null),
    writeResource: (specName, name, data) => {
      resources.set(name, { specName, data });
      return Promise.resolve({ name });
    },
    readModelData: () => Promise.resolve(asRows()),
  });

  await behavior.methods.cite.execute(
    behavior.methods.cite.arguments.parse({
      title: "Will",
      form: "image",
      part: "lines 1-10",
    }),
    context,
  );
  resources.set("info-p1.jpg", {
    specName: "scanInfo",
    data: {
      file: "p1.jpg",
      sha256: "aaa",
      read: true,
      at: "2026-01-01T00:00:00.000Z",
    },
  });

  // Case 1: manual readings (no explicit basis arg) still stamp basis.
  await behavior.methods.read.execute(
    behavior.methods.read.arguments.parse({
      reader: "reader-1 (claude)",
      text: "Old lines 1-10",
      blind: true,
    }),
    context,
  );
  await behavior.methods.read.execute(
    behavior.methods.read.arguments.parse({
      reader: "reader-2 (gpt)",
      text: "Old lines 1-10",
      blind: true,
    }),
    context,
  );
  const firstReading = resources.get("reading-reader-1-claude")?.data;
  assertEquals(firstReading?.basis, {
    scans: ["aaa"],
    part: "lines 1-10",
    disputeAt: null,
  });

  // Settle under the old part — settlement also stamps basis.
  await behavior.methods.settle.execute(
    behavior.methods.settle.arguments.parse({
      by: "owner",
      differences: "none",
      text: "Old lines 1-10",
    }),
    context,
  );
  const oldSettlement = resources.get("settlement")?.data;
  assertEquals(oldSettlement?.basis, {
    scans: ["aaa"],
    part: "lines 1-10",
    disputeAt: null,
  });
  assertEquals(currentSettlement(asRows())?.text, "Old lines 1-10");

  // Changing citation.part stamps partChangedAt and invalidates manual readings + settlement.
  await behavior.methods.cite.execute(
    behavior.methods.cite.arguments.parse({
      title: "Will",
      form: "image",
      part: "lines 20-30",
    }),
    context,
  );
  const partChangedAt = String(
    resources.get("citation")?.data.partChangedAt ?? "",
  );
  assertEquals(partChangedAt.length > 0, true);
  assertEquals(currentReadings(asRows()), []);
  assertEquals(currentSettlement(asRows()), null);

  // Unrelated citation edits preserve partChangedAt.
  await behavior.methods.cite.execute(
    behavior.methods.cite.arguments.parse({
      title: "Will (updated title)",
      form: "image",
      part: "lines 20-30",
    }),
    context,
  );
  assertEquals(resources.get("citation")?.data.partChangedAt, partChangedAt);

  // Case 2: adding one fresh reading under the new part does NOT resurrect the old settlement.
  resources.set("reading-reader-3", {
    specName: "reading",
    data: {
      reader: "reader-3 (gemini)",
      text: "New lines 20-30",
      blind: true,
      basis: { scans: ["aaa"], part: "lines 20-30", disputeAt: null },
      at: "9999-01-01T00:00:00.000Z",
    },
  });
  assertEquals(currentReadings(asRows()).length, 1);
  assertEquals(currentSettlement(asRows()), null);

  // Legacy settlements (without basis) also stay invalidated after a fresh reading
  // because partChangedAt advances unreadSince past settlement.at.
  resources.set("settlement", {
    specName: "settlement",
    data: {
      by: "owner",
      differences: "none",
      text: "Legacy settled text",
      at: "2026-01-02T00:00:00.000Z",
    },
  });
  assertEquals(currentReadings(asRows()).length, 1);
  assertEquals(currentSettlement(asRows()), null);
});
