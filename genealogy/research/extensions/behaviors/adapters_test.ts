import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { browse, downloadsFolder, DRIVERS } from "../../../_shared/browse.ts";
import { askAntigravity } from "../../../readers/antigravity/extensions/behaviors/antigravity.ts";
import { writeTask } from "../../../_shared/handouts.ts";
import { DeskSettings } from "../../../_shared/desk_settings.ts";
import { isUncollected } from "../../../_shared/investigation.ts";
import { Job, settle } from "../../../_shared/jobs.ts";
import { notifierFor } from "../../../_shared/notifier.ts";
import { visit } from "../../../_shared/site.ts";
import {
  type BackendContext,
  backendFor,
  defaultBackendName,
  ReaderSettings,
  upgradeReaderAttributes,
} from "../../../_shared/reader_backends.ts";
import { loadSearches, pastSearches } from "../../../_shared/history.ts";
import { loadHolds } from "../../../_shared/queue_data.ts";
import type { Context, StoredRecord } from "../../../_shared/runtime.ts";
import { behavior as desk } from "./desk.ts";
import { behavior as familysearch } from "../../../archives/familysearch/extensions/behaviors/familysearch.ts";
import {
  address as fold3Address,
  behavior as fold3,
  namedAfter,
} from "../../../archives/fold3/extensions/behaviors/fold3.ts";
import { behavior as question } from "./question.ts";
import { behavior as reader, choicesFor } from "./reader.ts";

type Call = Parameters<Context["runModel"]>[0];
type Data = StoredRecord["attributes"];
const item = (
  modelName: string,
  specName: string,
  attributes: Data,
): StoredRecord => ({
  name: specName,
  specName,
  modelName,
  modelType: "",
  attributes,
});
const { signal } = new AbortController();
function mockContextWith<G>(
  globalArgs: G,
  overrides: Partial<Context<G>> = {},
): Context<G> {
  const unused = () => {
    throw new Error("unused in test");
  };
  return {
    globalArgs,
    definition: { name: "test" },
    signal,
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
const mockContext = (overrides: Partial<Context> = {}): Context =>
  mockContextWith({}, overrides);
const deno = Deno.execPath();
/** A command that runs this code. Tests can't rely on any other program. */
const program = (code: string, ...args: string[]) => [
  deno,
  "eval",
  code,
  ...args,
];

const message = {
  to: "somewhere",
  role: "investigator",
  question: "who",
  message: "Results are in",
} as const;
const telling = (runModel: Context["runModel"]) => ({
  runModel,
  repoDir: "/family",
  signal,
});

Deno.test("the T3 Code notifier sends to the runner named in the settings", async () => {
  const calls: Call[] = [];
  const context = telling((call) => {
    calls.push(call);
    return Promise.resolve(
      calls.length === 1
        ? { ok: true, resources: [] }
        : { ok: false, error: { message: "no thread" } },
    );
  });
  const notifier = notifierFor({ kind: "t3code", runner: "mine" }, context)!;
  assertEquals(await notifier.send(message), null);
  assertEquals(calls, [{
    modelType: "@josh/t3code/runner",
    name: "mine",
    method: "send",
    arguments: {
      threadId: "somewhere",
      name: "wake-who",
      prompt: "Results are in",
      wait: false,
    },
  }]);
  assertEquals(await notifier.send(message), "no thread");
});

Deno.test("the command notifier hands over JSON, and any failure is reported", async () => {
  const context = telling(() => Promise.reject(new Error("not used")));
  const send = (command: string[]) =>
    notifierFor({ kind: "command", command }, context)!.send(message);
  const file = await Deno.makeTempFile();
  try {
    const save = `Deno.writeTextFileSync(Deno.args[0],
      await new Response(Deno.stdin.readable).text())`;
    assertEquals(await send(program(save, file)), null);
    assertEquals(JSON.parse(await Deno.readTextFile(file)), {
      ...message,
      repository: "/family",
    });
  } finally {
    await Deno.remove(file);
  }
  const failed = await send(program("console.error('busy'); Deno.exit(3)"));
  assertStringIncludes(failed!, "exited with 3: busy");
  assertStringIncludes((await send(["/no/such/program"]))!, "couldn't run");
});

/** One question, with others already being investigated. */
function asking(others: number, settings: Data) {
  const saved: Record<string, Data> = {};
  saved.question = {
    asks: "?",
    status: "open",
    takenBy: null,
    takenUntil: null,
    at: "",
  };
  const investigation = {
    mainThread: "main",
    childThread: "child",
    round: 1,
    waitingFor: [],
    lastWake: null,
    stopped: null,
    at: "",
  };
  // Only the parts these methods use.
  const context = mockContext({
    definition: { name: "who" },
    repoDir: "/family",
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: (name) =>
      Promise.resolve(
        name === "desk" ? [item("desk", "settings", settings)] : [],
      ),
    queryData: (q) => {
      if (q.includes('"investigation"')) {
        return Promise.resolve(
          Array.from(
            { length: others },
            (_, i) => item(`other-${i}`, "investigation", investigation),
          ),
        );
      }
      const at = "2026-01-01T00:00:00Z";
      if (q.includes('"job"')) {
        return Promise.resolve([item("queue", "job", {
          id: "1",
          site: "fold3",
          method: "search",
          arguments: { text: "x" },
          questions: ["who"],
          urgent: false,
          by: "a",
          at,
        })]);
      }
      if (q.includes('"state"')) {
        return Promise.resolve([item("runner-fold3", "state", {
          job: "1",
          status: "done",
          tries: 1,
          notBefore: null,
          note: "2 of 2 saved",
          result: null,
          at,
        })]);
      }
      return Promise.resolve([]);
    },
    runModel: () => {
      throw new Error("question must not call back into desk");
    },
  });
  return { context, saved, investigation };
}

Deno.test("the desk decides how many questions run at once", async () => {
  const assign = (others: number, settings: Data) => {
    const { investigation } = asking(others, settings);
    const deskCtx = mockContextWith(DeskSettings.parse(settings), {
      definition: { name: "desk" },
      readModelData: (owner) =>
        Promise.resolve(
          owner === "who"
            ? [
              item("who", "question", { asks: "?", about: [], status: "open" }),
            ]
            : [],
        ),
      queryData: () =>
        Promise.resolve(
          Array.from(
            { length: others },
            (_, i) => item(`other-${i}`, "investigation", investigation),
          ),
        ),
      runModel: () => Promise.resolve({ ok: true, resources: [] }),
    });
    return desk.methods.assign_investigation.execute(
      {
        question: "who",
        mainThread: "main",
        childThread: "child",
        maxRounds: 6,
      },
      deskCtx,
    );
  };
  await assign(1, {});
  await assertRejects(() => assign(2, {}), Error, "maxInvestigations");
  await assign(7, { maxInvestigations: 8 });
  await assertRejects(() => assign(8, { maxInvestigations: 8 }));
  assertThrows(() => DeskSettings.parse({ maxInvestigations: 0 }));
  // Direct unserialized question.assign is rejected when a desk exists without a reservation,
  // and no public admittedByDesk bypass exists.
  assertEquals(
    "admittedByDesk" in question.methods.assign.arguments.shape,
    false,
  );
  await assertRejects(
    () =>
      question.methods.assign.execute(
        { mainThread: "main", childThread: "child", maxRounds: 6 },
        asking(0, {}).context,
      ),
    Error,
    "desk.assign_investigation",
  );
});

Deno.test("two investigators can't be given the same person", async () => {
  const { saved, investigation } = asking(0, {});
  saved.question.about = ["ann-example", "bob-example"];
  const assign = (theirs: Data, about: string[]) =>
    desk.methods.assign_investigation.execute(
      {
        question: "who",
        mainThread: "main",
        childThread: "child",
        maxRounds: 6,
      },
      mockContextWith(DeskSettings.parse({}), {
        definition: { name: "desk" },
        readModelData: (owner) =>
          Promise.resolve(
            owner === "who" ? [item("who", "question", saved.question)] : [],
          ),
        queryData: () =>
          Promise.resolve([
            item("other", "investigation", { ...investigation, ...theirs }),
            item("other", "question", { ...saved.question, about }),
          ]),
        runModel: () => Promise.resolve({ ok: true, resources: [] }),
      }),
    );
  await assertRejects(
    () => assign({}, ["bob-example"]),
    Error,
    "other is already being investigated and is also about bob-example",
  );
  await assign({}, ["cat-example"]);
  await assign({ stopped: "Released" }, ["bob-example"]);
});

Deno.test("with no notifier, results wait to be picked up and hold their place", async () => {
  const { context, saved, investigation } = asking(0, {
    notifier: { kind: "none" },
  });
  saved.investigation = { ...investigation, waitingFor: ["1"] };
  await question.methods.wake.execute({}, context);
  const after = saved.investigation;
  assertEquals([after.round, after.waitingFor, after.stopped], [2, [], null]);
  const { to, note } = after.lastWake as { to: "nobody"; note: string };
  assertEquals(to, "nobody");
  assertStringIncludes(note, "2 of 2 saved");
  const seen = { ...investigation, maxRounds: 6 };
  const wake = { at: "", to, note };
  assertEquals(isUncollected({ ...seen, lastWake: wake }), true);
  // Waiting again means they picked it up.
  const again = { ...seen, lastWake: wake, waitingFor: ["2"] };
  assertEquals(isUncollected(again), false);
});

Deno.test("the desk saves its settings only when they change", async () => {
  let saved: Data | null = null;
  let writes = 0;
  const run = (globalArgs: Data) =>
    desk.methods.save_settings.execute(
      {},
      mockContextWith(DeskSettings.parse(globalArgs), {
        readResource: () => Promise.resolve(saved),
        writeResource: (_, name, data) => {
          saved = data;
          writes++;
          return Promise.resolve({ name });
        },
      }),
    );
  await run({});
  await run({});
  assertEquals([writes, saved], [1, {
    maxInvestigations: 2,
    notifier: { kind: "none" },
  }]);
  await run({ notifier: { kind: "t3code" } });
  assertEquals(writes, 2);
});

const reading = (
  settings: Data,
  runModel: Context["runModel"] = () => Promise.reject(new Error("not used")),
  data: () => StoredRecord[] = () => [],
) => {
  const context: BackendContext = {
    definition: { name: "reader-1" },
    signal,
    runModel,
    readModelData: () => Promise.resolve(data()),
  };
  return backendFor(
    ReaderSettings.parse({ model: "m-1", ...settings }),
    context,
  );
};
const task = { folder: "/scan", prompt: "Read it", schema: { type: "object" } };

Deno.test("only the readers we lock down count as sealed", () => {
  const sealed = (settings: Data) => reading(settings).sealed;
  assertEquals(
    sealed({
      provider: "behavior",
      modelType: "@josh/genealogy/readers/claude",
      sealed: true,
    }),
    true,
  );
  assertEquals(
    sealed({
      provider: "behavior",
      modelType: "@josh/genealogy/readers/antigravity",
    }),
    false,
  );
  assertEquals(sealed({ provider: "command", command: ["x"] }), false);
  assertEquals(
    sealed({ provider: "command", command: ["x"], sealed: true }),
    true,
  );
  // Each says what it is missing, before any scan is prepared.
  assertThrows(() => reading({ provider: "behavior" }), Error, "modelType");
  assertThrows(() => reading({ provider: "command" }), Error, "command");
});

Deno.test("a fallback never repeats the company behind the other reading", () => {
  const settings = ReaderSettings.parse({
    provider: "behavior",
    modelType: "@josh/genealogy/readers/antigravity",
    model: "gemini-9",
    fallbacks: [
      {
        provider: "behavior",
        modelType: "@josh/genealogy/readers/claude",
        model: "claude-9",
      },
      {
        provider: "behavior",
        modelType: "@josh/genealogy/readers/codex",
        model: "gpt-9",
      },
    ],
  });
  const next = (readings: string[], ...spent: string[]) =>
    choicesFor(
      settings,
      readings.map((reader) =>
        item("will", "reading", { reader, text: "x", blind: true, at: "2026" })
      ),
      "reader-2",
      new Set(spent),
    ).map((c) => c.model);
  assertEquals(next([]), ["gemini-9", "claude-9", "gpt-9"]);
  assertEquals(next(["reader-1 (gpt-8)"], "gemini-9"), ["claude-9"]);
  assertEquals(next(["reader-1 (claude-8)"], "gemini-9"), ["gpt-9"]);
  assertEquals(
    next(["reader-1 (claude-8)", "Bob (gpt-8)"], "gemini-9"),
    [],
  );
});

Deno.test("upgradeReaderAttributes migrates legacy claude/codex/antigravity definitions cleanly", () => {
  const migrated = upgradeReaderAttributes({
    pass: 1,
    provider: "claude",
    model: "claude-sonnet-4",
    agentVersion: "2.1.0",
    fallbacks: [
      { provider: "codex", model: "gpt-5.4" },
      { provider: "antigravity", model: "gemini-2.5-pro" },
    ],
  });
  const parsed = ReaderSettings.parse(migrated);
  assertEquals(parsed.provider, "behavior");
  assertEquals(parsed.modelType, "@josh/genealogy/readers/claude");
  assertEquals(parsed.sealed, true);
  assertEquals(parsed.extraArgs, { agentVersion: "2.1.0" });
  assertEquals(parsed.fallbacks[0].provider, "behavior");
  assertEquals(parsed.fallbacks[0].modelType, "@josh/genealogy/readers/codex");
  assertEquals(parsed.fallbacks[0].sealed, true);
  assertEquals(parsed.fallbacks[1].provider, "behavior");
  assertEquals(
    parsed.fallbacks[1].modelType,
    "@josh/genealogy/readers/antigravity",
  );
  assertEquals(parsed.fallbacks[1].sealed, false);
});

Deno.test("generic behavior readers implement the read trait contract", async () => {
  const customCalls: Call[] = [];
  const custom = reading(
    {
      provider: "behavior",
      modelType: "@example/my-reader",
      behaviorName: "custom-ocr",
      method: "transcribe",
      extraArgs: { temperature: 0 },
    },
    (call) => {
      customCalls.push(call);
      return Promise.resolve({ ok: true, resources: [{ name: "reading" }] });
    },
    () => [{
      ...item("custom-ocr", "reading", {
        output: '{"transcription":"ok"}',
        outOfUsage: false,
        sealed: true,
        at: "2026-01-01T00:00:00Z",
      }),
      name: "reading",
    }],
  );
  assertEquals(await custom.ask(task), {
    output: '{"transcription":"ok"}',
    outOfUsage: false,
    sealed: true,
  });
  assertEquals(customCalls[0].modelType, "@example/my-reader");
  assertEquals(customCalls[0].name, "custom-ocr");
  assertEquals(customCalls[0].method, "transcribe");
  assertEquals(customCalls[0].arguments.temperature, 0);
});

Deno.test("generic behavior notifier expands placeholders and invokes any Swamp behavior", async () => {
  const calls: Call[] = [];
  const notifier = notifierFor(
    {
      kind: "behavior",
      modelType: "@example/slack/channel",
      name: "alerts",
      method: "post",
      arguments: {
        channel: "{to}",
        title: "{role}:{question}",
        body: "{message} ({repository})",
        silent: true,
      },
    },
    {
      repoDir: "/repo/family",
      signal,
      runModel: (call) => {
        calls.push(call);
        return Promise.resolve({ ok: true, resources: [] });
      },
    },
  )!;
  assertEquals(
    await notifier.send({
      to: "#research",
      role: "investigator",
      question: "parents-of-ann",
      message: "Results ready",
    }),
    null,
  );
  assertEquals(calls, [{
    modelType: "@example/slack/channel",
    name: "alerts",
    method: "post",
    arguments: {
      channel: "#research",
      title: "investigator:parents-of-ann",
      body: "Results ready (/repo/family)",
      silent: true,
    },
  }]);
});

Deno.test("command browser driver executes a configured CLI command and returns JSON", async () => {
  const prevDriver = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  const prevCmd = Deno.env.get("GENEALOGY_BROWSER_COMMAND");
  const dir = await Deno.makeTempDir();
  const script = join(dir, "driver.sh");
  try {
    await Deno.writeTextFile(
      script,
      '#!/bin/sh\ncat >/dev/null\necho \'{"ok":true,"hits":2}\'\n',
    );
    Deno.env.set("GENEALOGY_BROWSER_DRIVER", "command");
    Deno.env.set(
      "GENEALOGY_BROWSER_COMMAND",
      JSON.stringify(["/bin/sh", script]),
    );
    assertEquals(await browse("return {};", signal), { ok: true, hits: 2 });
  } finally {
    if (prevDriver === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", prevDriver);
    if (prevCmd === undefined) Deno.env.delete("GENEALOGY_BROWSER_COMMAND");
    else Deno.env.set("GENEALOGY_BROWSER_COMMAND", prevCmd);
    await Deno.remove(dir, { recursive: true });
  }
});

/** A handout reader in a family where nothing new is waiting. */
async function handedOut(
  work: (h: {
    folder: string;
    task: string;
    run: () => Promise<unknown>;
    calls: Call[];
    saved: Data[];
    set: (changes: Data) => void;
    moveTo: (thread: string) => void;
  }) => Promise<void>,
  { sends = true, reads = true, waiting = [] }: {
    sends?: boolean;
    reads?: boolean;
    waiting?: StoredRecord[];
  } = {},
) {
  let mainThread = "main-1";
  const folder = await Deno.makeTempDir();
  const task = await writeTask(folder, "Read it", { type: "object" });
  let handout: Data = {
    record: "will",
    folder,
    tasks: [task],
    model: "m-1",
    startWith: { providerInstanceId: "antigravity" },
    // No toldTo, like one saved before that was kept.
    told: null,
    closed: null,
    at: "2026-01-01T00:00:00Z",
  };
  const calls: Call[] = [];
  const saved: Data[] = [];
  const context = mockContextWith(
    reader.globalArguments.parse({
      pass: 1,
      provider: "handout",
      model: "m-1",
    }),
    {
      definition: { name: "reader-1" },
      repoDir: "/family",
      queryData: (predicate) =>
        Promise.resolve(predicate.includes("/record") ? waiting : []),
      extensionFile: (path) => path,
      dataRepository: {
        getContent: () => Promise.resolve(new Uint8Array([1])),
      },
      readModelData: (name) => {
        if (name === "desk") {
          return Promise.resolve([
            item("desk", "desk", { mainThread }),
            item("desk", "settings", { notifier: { kind: "t3code" } }),
          ]);
        }
        if (name === "reader-1") {
          return Promise.resolve([item("reader-1", "handout", handout)]);
        }
        return Promise.resolve([]);
      },
      writeResource: (spec, name, data) => {
        if (spec === "handout") handout = data;
        if (spec !== "run") saved.push({ spec, ...data });
        return Promise.resolve({ name });
      },
      runModel: (call) => {
        calls.push(call);
        const ok = call.method === "read" ? reads : sends;
        return Promise.resolve(
          ok
            ? { ok: true, resources: [] }
            : { ok: false, error: { message: "busy" } },
        );
      },
    },
  );
  const run = () =>
    reader.methods.work.execute({ most: 1, atOnce: 1 }, context);
  try {
    await work({
      folder,
      task,
      run,
      calls,
      saved,
      set: (changes) => handout = { ...handout, ...changes },
      moveTo: (thread) => mainThread = thread,
    });
  } finally {
    await removeDirIfPresent(folder);
  }
}
async function removeDirIfPresent(path: string) {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}
const answer = JSON.stringify({
  transcription: "In the name of God",
  unclear: [],
  needs_second_reader: true,
});
const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

Deno.test("a handed-out scan asks the main thread for a child once, then collects its answer", () =>
  handedOut(async ({ folder, task, run, calls, saved }) => {
    await run();
    assertEquals(calls.map((c) => [c.method, c.arguments.threadId]), [
      ["send", "main-1"],
    ]);
    const { prompt } = calls[0].arguments;
    assertStringIncludes(String(prompt), task);
    assertStringIncludes(String(prompt), "antigravity");
    // The record's name would give the answer away.
    assertEquals(String(prompt).includes("will"), false);
    await run();
    assertEquals(calls.length, 1);

    await Deno.writeTextFile(join(folder, "answer.json"), '{"transcr');
    await run();
    assertEquals(calls.length, 1, "half an answer is left alone");
    await Deno.writeTextFile(join(folder, "answer.json"), answer);
    await run();
    const { name, method, arguments: read } = calls[1];
    assertEquals([name, method], ["will", "read"]);
    assertEquals(
      [read.reader, read.text, read.blind, read.sealed, read.hard],
      ["reader-1 (m-1)", "In the name of God", true, false, true],
    );
    assertEquals(z.string().safeParse(saved.at(-1)?.closed).success, true);
    assertEquals(await exists(folder), false);
    await run();
    assertEquals(calls.length, 2);
  }));

Deno.test("an answer that can't be saved yet is kept, and an unusable one counts as a try", async () => {
  await handedOut(
    async ({ folder, run, saved }) => {
      await Deno.writeTextFile(join(folder, "answer.json"), answer);
      await assertRejects(run, Error, "busy");
      assertEquals([await exists(folder), saved.length], [true, 0]);
    },
    { reads: false },
  );
  await handedOut(async ({ folder, run, calls, saved }) => {
    await Deno.writeTextFile(join(folder, "answer.json"), "{}");
    await run();
    assertEquals(calls, []);
    assertEquals(saved.map((s) => s.spec), ["attempt", "handout"]);
  });
});

Deno.test("a new main thread is told about scans the old one was given", () =>
  handedOut(async ({ run, calls, saved, moveTo }) => {
    await run();
    moveTo("main-2");
    await run();
    await run();
    assertEquals(calls.map((c) => c.arguments.threadId), ["main-1", "main-2"]);
    assertEquals(saved.map((s) => s.toldTo), ["main-1", "main-2"]);
  }));

const hoursAgo = (n: number) =>
  new Date(Date.now() - n * 3_600_000).toISOString();

/** Runs with a stand-in for uv, which makes the close-ups. */
async function withCloseUps(work: () => Promise<void>) {
  const bin = await Deno.makeTempDir();
  const path = Deno.env.get("PATH")!;
  // uv run --quiet --script closeups.py <source> <folder> ...
  await Deno.writeTextFile(
    join(bin, "uv"),
    '#!/bin/sh\nmkdir "$6/1"\necho \'[["page1-whole.jpg"]]\'\n',
    { mode: 0o755 },
  );
  try {
    Deno.env.set("PATH", `${bin}:${path}`);
    await work();
  } finally {
    Deno.env.set("PATH", path);
    await Deno.remove(bin, { recursive: true });
  }
}
const deed = [
  item("deed", "citation", { title: "A deed", form: "image" }),
  item("deed", "scanInfo", { file: "1.jpg" }),
];

Deno.test("an agent that never answers counts as a try, and the next scan takes its place", () =>
  withCloseUps(() =>
    handedOut(async ({ folder, run, calls, saved, set }) => {
      set({ told: hoursAgo(1), toldTo: "main-1" });
      await run();
      assertEquals([calls.length, saved.length], [0, 0]);
      set({ told: hoursAgo(3) });
      await run();
      assertEquals(await exists(folder), false);
      assertEquals(
        saved.map((s) => {
          let state = "other";
          if (s.closed === undefined) state = "none";
          else if (s.closed === null) state = "open";
          else if (z.string().safeParse(s.closed).success) state = "closed";
          return [s.spec, s.record, state];
        }),
        [
          ["attempt", "will", "none"],
          ["handout", "will", "closed"],
          // Laid out and told in one run, so written once.
          ["handout", "deed", "open"],
        ],
      );
      assertEquals([saved[0].tries, saved[2].toldTo], [1, "main-1"]);
      assertEquals(calls.map((c) => c.method), ["send"]);
      await Deno.remove(String(saved[2].folder), { recursive: true });
    }, { waiting: deed })
  ));

Deno.test("a scan nobody could be told about is still saved, once", () =>
  withCloseUps(() =>
    handedOut(async ({ folder, run, saved, set }) => {
      set({ closed: hoursAgo(1) });
      await run();
      assertEquals(saved.map((s) => [s.spec, s.record, s.told]), [
        ["handout", "deed", null],
      ]);
      await Deno.remove(String(saved[0].folder), { recursive: true });
      assertEquals(await exists(folder), true);
    }, { waiting: deed, sends: false })
  ));

Deno.test("a reader is never told who a record may be about", () =>
  withCloseUps(() =>
    handedOut(async ({ run, calls, saved, set }) => {
      set({ closed: hoursAgo(1) });
      await run();
      const { tasks, folder } = saved[0] as { tasks: string[]; folder: string };
      const told = await Deno.readTextFile(tasks[0]) +
        JSON.stringify([calls, saved]);
      for (const word of ["ann-example", "somebody-1", "mayBeAbout"]) {
        assertEquals(told.includes(word), false, word);
      }
      await Deno.remove(folder, { recursive: true });
    }, {
      waiting: [
        ...deed,
        item("deed", "mayBeAbout", {
          people: ["ann-example"],
          by: "somebody-1",
          at: hoursAgo(0),
        }),
      ],
    })
  ));

Deno.test("a late answer still counts", () =>
  handedOut(async ({ folder, run, calls, saved, set }) => {
    set({ told: hoursAgo(3), toldTo: "main-1" });
    await Deno.writeTextFile(join(folder, "answer.json"), answer);
    await run();
    assertEquals(calls.map((c) => c.method), ["read"]);
    assertEquals(saved.map((s) => s.spec), ["handout"]);
  }));

Deno.test("a main thread that can't be reached is asked again, and a lost folder is let go", async () => {
  await handedOut(async ({ run, calls, saved }) => {
    await run();
    await run();
    assertEquals([calls.length, saved.length], [2, 0]);
  }, { sends: false });
  await handedOut(async ({ folder, run, calls, saved }) => {
    await Deno.remove(folder, { recursive: true });
    await run();
    assertEquals(calls, []);
    assertEquals(z.string().safeParse(saved[0].closed).success, true);
  });
});

Deno.test("the command reader fills in its arguments and reads what is printed", async () => {
  const folder = await Deno.makeTempDir();
  try {
    const ask = (command: string[]) =>
      reading({ provider: "command", command }).ask({ ...task, folder });
    const echo = `const [folder, prompt, schema, model] = Deno.args;
      console.log(JSON.stringify({ folder, model,
        prompt: Deno.readTextFileSync(prompt),
        schema: JSON.parse(Deno.readTextFileSync(schema)),
        apart: !prompt.startsWith(folder) }))`;
    const answer = await ask(
      program(echo, "{folder}", "{prompt}", "{schema}", "{model}"),
    );
    assertEquals(JSON.parse(answer.output), {
      folder,
      model: "m-1",
      prompt: "Read it",
      schema: task.schema,
      apart: true,
    });
    assertEquals([...Deno.readDirSync(folder)], []);
    const exits = (code: number) =>
      ask(program(`console.error('later'); Deno.exit(${code})`));
    assertEquals((await exits(75)).outOfUsage, true);
    await assertRejects(() => exits(1), Error, "exited with 1: later");
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test("a Gemini reading is kept only if it stayed with the pictures", async () => {
  const folder = await Deno.makeTempDir();
  try {
    const real = await Deno.realPath(folder);
    const ask = (steps: [string, string?][], result: Data) => {
      const events = [
        ...steps.map(([tool_name, Path]) => ({
          event: "step_update",
          step_update: {
            step_type: "tool",
            tool_name,
            tool_info: { parameters: { Path } },
          },
        })),
        { event: "result", result },
      ];
      const print = `for (const e of ${JSON.stringify(events)})
        console.log(JSON.stringify(e))`;
      return askAntigravity({
        ...task,
        folder,
        model: "m-1",
        effort: "high",
        signal,
        minutes: 1,
      }, program(print));
    };
    const read = { status: "SUCCESS", structured_output: { a: 1 } };
    const page: [string, string] = ["read_file", `${real}/page1.jpg`];
    assertEquals(await ask([page], read), {
      output: '{"a":1}',
      outOfUsage: false,
    });
    for (
      const step of [
        ["search_web"],
        ["read_file", "/etc/hosts"],
        ["read_file", `${real}-2/page1.jpg`],
        ["read_file", `${real}/../notes.txt`],
      ] as [string, string?][]
    ) {
      await assertRejects(() => ask([page, step], read), Error, "looked past");
    }
    const full = { status: "ERROR", error: "RESOURCE_EXHAUSTED" };
    assertEquals((await ask([page], full)).outOfUsage, true);
    await assertRejects(() => ask([], { status: "ERROR", error: "no" }));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test("sites use whichever browser is named, and a closed one costs no try", async () => {
  const before = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  let script = "";
  let closed = false;
  DRIVERS.fake = {
    downloadsFolder: () => join("/", "fake"),
    isOffline: (error) => error === "ECONNREFUSED",
    run: async (code, _signal, beforeClosing) => {
      if (closed) throw new Error("ECONNREFUSED");
      script = code;
      await beforeClosing();
      return { ok: true };
    },
  };
  try {
    Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
    let waited = false;
    const answer = await browse("return 1;", signal, () => {
      waited = true;
      return Promise.resolve();
    });
    assertEquals([answer, waited, downloadsFolder()], [
      { ok: true },
      true,
      join("/", "fake"),
    ]);
    // Every script can count on this, whatever runs it.
    assertStringIncludes(script, "const until = ");
    closed = true;
    const error = await browse("", signal).catch((e: Error) => String(e));
    const job = Job.parse({
      id: "1",
      site: "fold3",
      method: "search",
      arguments: {},
      urgent: false,
      by: "a",
      at: "",
    });
    const after = settle(
      job,
      null,
      { ok: false, error: String(error) },
      new Date(),
    );
    assertEquals([after.status, after.tries], ["waiting", 0]);

    Deno.env.set("GENEALOGY_BROWSER_DRIVER", "missing");
    assertThrows(() => downloadsFolder(), Error, "It can be browse");
  } finally {
    delete DRIVERS.fake;
    if (before === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", before);
  }
});

Deno.test("a site that sends the browser off to sign in is paused, not tried again", async () => {
  const before = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  let error = "";
  DRIVERS.fake = {
    downloadsFolder: () => join("/", "fake"),
    isOffline: () => false,
    run: () => Promise.reject(new Error(error)),
  };
  const saved: Record<string, Data> = {};
  try {
    Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
    error =
      "The page navigated to https://ident.example.org/en/identity/login/?state=https://example.org/a while eval ran";
    await familysearch.methods.open_page.execute(
      { ark: "3:1:AAAA-BBBB", again: false },
      mockContext({
        readResource: (name) => Promise.resolve(saved[name] ?? null),
        writeResource: (_, name, data) => {
          saved[name] = data;
          return Promise.resolve({ name });
        },
      }),
    );
    assertEquals(saved["hold-search"].reason, "The site said: Sign in");
    // An address that only mentions a login elsewhere is an ordinary mistake.
    error =
      "The page navigated to https://example.org/a?next=/login while eval ran";
    await assertRejects(() => browse("", signal), Error, "navigated");
  } finally {
    delete DRIVERS.fake;
    if (before === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", before);
  }
});

Deno.test("everyone who asks a site for something waits out the same rest", async () => {
  const saved: Record<string, Data> = {};
  const context = mockContext({
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
  });
  const pace = { search: 0.1, download: 0.3 };
  const took = async (what: () => Promise<unknown>) => {
    const from = performance.now();
    await what();
    return performance.now() - from;
  };
  const ask = (what: "search" | "download", over = {}) =>
    visit(context, what, () => Promise.resolve("page"), { pace, ...over });
  assertEquals(await took(() => ask("search")) < 50, true);
  // The rest comes before the next request, whoever makes it.
  assertEquals(await took(() => ask("download")) >= 90, true);
  assertEquals(await took(() => ask("search")) >= 290, true);
  // Nothing may be saved by these, so they rest before they end.
  delete saved.visit;
  assertEquals(
    await took(() => ask("search", { another: true })) >= 90,
    true,
  );
  const broken = () =>
    assertRejects(
      () =>
        visit(context, "search", () => Promise.reject(new Error("no")), {
          pace,
        }),
      Error,
      "no",
    );
  assertEquals(await took(broken) >= 90, true);
  assertEquals(saved.visit, undefined);
});

Deno.test("opening a page directly leaves the site its rest", async () => {
  const before = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  let ark = "3:1:AAAA-BBBB";
  DRIVERS.fake = {
    downloadsFolder: () => "/fake",
    isOffline: () => false,
    run: () =>
      Promise.resolve({
        ark,
        image: "7",
        text: "SKIP TO DETAILS PANEL\nA book\nLEARN MORE\nSome old words",
      }),
  };
  Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
  try {
    const saved: Record<string, Data> = {};
    const context = mockContext({
      readResource: (name) => Promise.resolve(saved[name] ?? null),
      writeResource: (_, name, data) => {
        saved[name] = data;
        return Promise.resolve({ name });
      },
    });
    const { open_page, open_image } = familysearch.methods;
    await open_page.execute({ ark, again: false }, context);
    assertEquals(saved["page-3-1-aaaa-bbbb"].machineText, "Some old words");
    const rest = Date.parse(String(saved.visit.until)) - Date.now();
    assertEquals(rest > 1_500 && rest <= 4_000, true);
    // A page reached by its number is saved under its own ark.
    delete saved.visit;
    const from = ark;
    ark = "3:1:CCCC-DDDD";
    await open_image.execute({ ark: from, image: 7 }, context);
    assertEquals(saved["page-3-1-cccc-dddd"].ark, ark);
  } finally {
    delete DRIVERS.fake;
    if (before === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", before);
  }
});

Deno.test("a Fold3 search can ask for a person and a war", () => {
  assertEquals(
    fold3Address({ name: "Ann Example", war: "US Civil War" }),
    "https://www.fold3.com/search?docQuery=(fieldedKeywords:!((texts:!(Ann+Example),type:full-name)),filters:!((type:military.conflict,values:!((label:US+Civil+War,value:US+Civil+War)))))",
  );
  assertEquals(
    fold3Address({ text: "Ann Example" }, 50),
    "https://www.fold3.com/search?docQuery=(keywords:%22Ann%20Example%22,offset:50)",
  );
  assertEquals(
    fold3.methods.search.arguments.safeParse({ by: "a" }).success,
    false,
  );
});

Deno.test("a Fold3 file is known by the title of its page", () => {
  const card =
    "Company C,B - Example, Ann - US, Civil War Pensions Index - Fold3";
  assertEquals(namedAfter("Company C B - Example Ann.jpg", card), true);
  assertEquals(namedAfter("Company C B - Example Ann (1).jpg", card), true);
  assertEquals(namedAfter("Example Ann - Page 1.jpg", card), false);
  assertEquals(namedAfter("image - 2026-12-24T051209.735.jpg", card), false);
  const page = "Example, Ann - Page 1 - US, Civil War Service Records - Fold3";
  assertEquals(namedAfter("Example Ann - Page 1.jpg", page), true);
});

Deno.test("a reader reads several scans side by side, each once, and no more than asked", async () => {
  const names = ["a", "b", "c", "d", "e"];
  const failed: string[] = [];
  let now = 0;
  let most = 0;
  const context = mockContextWith(
    reader.globalArguments.parse({
      pass: 1,
      provider: "command",
      command: ["x"],
      model: "m-1",
    }),
    {
      definition: { name: "reader-1" },
      repoDir: "/family",
      queryData: (predicate) =>
        Promise.resolve(
          predicate.includes("/record")
            ? names.flatMap((n) => [
              item(n, "citation", { title: "A page", form: "image" }),
              item(n, "scanInfo", { file: "a.jpg" }),
            ])
            : [],
        ),
      extensionFile: (path) => path,
      dataRepository: {
        // A scan that has gone missing, so nothing has to be really read.
        getContent: async () => {
          most = Math.max(most, ++now);
          await new Promise((done) => setTimeout(done, 5));
          now--;
          return null;
        },
      },
      writeResource: (spec, name, data) => {
        if (spec === "run") runs.push(data);
        else failed.push(name);
        return Promise.resolve({ name });
      },
    },
  );
  const runs: Data[] = [];
  await reader.methods.work.execute({ most: 4, atOnce: 3 }, context);
  assertEquals(most, 3);
  assertEquals(
    failed.sort(),
    ["attempt-a", "attempt-b", "attempt-c", "attempt-d"],
  );
  assertEquals(runs.at(-1)?.status, "failed");
  assertEquals(runs.at(-1)?.attempted, 4);
  assertEquals(runs.at(-1)?.failed, 4);
  assertEquals(runs.at(-1)?.succeeded, 0);
});

Deno.test("FamilySearch searches indexed records and keeps names, events and relatives", async () => {
  const before = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  const saved: Record<string, Data> = {};
  const context = mockContext({
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
  });
  const search = familysearch.methods.search_records;
  let path = "/en/search/record/results";
  let text = "Historical Record Search Results (1,257)";
  let visits = 0;
  let address = "";
  const row = (ids: string[], ...cells: string[]) => ({
    querySelectorAll: (selector: string) =>
      selector.startsWith("a[")
        ? ids.map((id) => ({
          href: `https://www.familysearch.org/ark:/61903/${id}?lang=en`,
        }))
        : cells.map((innerText) => ({ innerText })),
  });
  const rows = [
    row(
      ["3:1:PAGE", "1:1:ABCD-123"],
      "Ann O’Neil\nPrincipal\nAlabama County Marriages",
      "Birth 1860 Ohio\nMarriage • 4 May 1880\nMobile, Alabama",
      "Spouse: Pat Jones",
    ),
    row(
      ["3:1:PAGE"],
      "Pat Jones\nCounty Register",
      "Residence: 1880 Mobile, Alabama",
    ),
    row(
      ["1:1:ABCD-123"],
      "Ann O’Neil\nPrincipal\nAlabama County Marriages",
      "Marriage 4 May 1880 Mobile, Alabama",
      "Spouse: Pat Jones",
    ),
    row(["invalid"], "Ignore this"),
  ];
  DRIVERS.records = {
    downloadsFolder: () => "",
    isOffline: () => false,
    run: (code) => {
      visits++;
      // Execute the browser script against the rendered cells of a table.
      const page = {
        goto: (url: string) => address = url,
        screenshot: () => {},
        waitForTimeout: () => {},
        evaluate: (f: () => unknown) => f(),
      };
      const document = {
        body: { innerText: text },
        querySelector: () => true,
        querySelectorAll: () => rows,
      };
      return new Function(
        "page",
        "document",
        "location",
        `return (async () => {${code}})()`,
      )(page, document, { pathname: path });
    },
  };
  try {
    Deno.env.set("GENEALOGY_BROWSER_DRIVER", "records");
    const args = search.arguments.parse({
      givenName: "Ann",
      surname: "O’Neil",
      place: "Mobile, Alabama",
      from: 1879,
      to: 1881,
      eventType: "marriage",
      collectionId: "12345",
      spouseGivenName: "Pat",
      spouseSurname: "Jones",
      fatherGivenName: "John",
      fatherSurname: "O’Neil",
      motherGivenName: "Jane",
      motherSurname: "Smith",
      by: "a",
      question: "who",
      limit: 20,
    });
    const run = async (over = {}) => {
      delete saved.visit;
      const result = await search.execute({ ...args, ...over }, context);
      const name = result.dataHandles.find((h) =>
        h.name.startsWith("search-")
      )!.name;
      return familysearch.resources.search.schema.parse(saved[name]);
    };
    const result = await run();
    const url = new URL(address);
    assertEquals(url.pathname, path);
    assertEquals(Object.fromEntries(url.searchParams), {
      count: "20",
      "q.givenName": "Ann",
      "q.surname": "O’Neil",
      "q.marriageLikePlace": "Mobile, Alabama",
      "q.marriageLikeDate.from": "1879",
      "q.marriageLikeDate.to": "1881",
      "f.collectionId": "12345",
      "q.spouseGivenName": "Pat",
      "q.spouseSurname": "Jones",
      "q.fatherGivenName": "John",
      "q.fatherSurname": "O’Neil",
      "q.motherGivenName": "Jane",
      "q.motherSurname": "Smith",
    });
    assertEquals([
      result.status,
      result.total,
      result.question,
      result.hits.length,
    ], ["partial", 1257, "who", 2]);
    const [first, second] = result.hits;
    assertEquals([
      first.id,
      first.title,
      first.date?.raw,
      first.place?.raw,
      first.isNew,
    ], [
      "1:1:ABCD-123",
      "Ann O’Neil — Alabama County Marriages",
      "4 May 1880",
      "Mobile, Alabama",
      true,
    ]);
    assertStringIncludes(first.preview, "Spouse: Pat Jones");
    assertEquals(
      second.url,
      "https://www.familysearch.org/ark:/61903/3:1:PAGE",
    );
    assertEquals(
      (await search.execute({ ...args, limit: 2 }, context)).dataHandles,
      [],
    );
    assertEquals(visits, 1);
    assertEquals(
      (await run({ again: true, limit: 1 })).hits.map((h) => h.isNew),
      [false],
    );
    for (
      const [eventType, key] of Object.entries({
        birth: "birthLike",
        death: "deathLike",
        residence: "residence",
        any: "any",
      })
    ) {
      await run({ eventType });
      assertEquals(
        new URL(address).searchParams.get(`q.${key}Date.from`),
        "1879",
      );
    }
    rows.length = 0;
    text = "Historical Record Search Results (0)";
    assertEquals((await run({ surname: "Test" })).status, "failed");
    text += " No Results Found";
    assertEquals((await run({ surname: "Test" })).total, 0);
    rows.push(row(["1:1:FAKE"], "Ann Jones\nUnited States Census, 1950"));
    text =
      "Historical Record Search Results (1)\nCreate a free account or sign in";
    const blocked = await run({ surname: "New" });
    assertEquals([blocked.status, blocked.hits, saved["hold-search"].reason], [
      "blocked",
      [],
      "The site said: Sign in",
    ]);
    await assertRejects(
      () => run({ surname: "Another" }),
      Error,
      "No search here",
    );
    delete saved["hold-search"];
    path = "/en/identity/login/";
    text = "Historical Record Search Results (1)";
    assertEquals((await run({ surname: "Another" })).status, "blocked");
    assertEquals(saved["hold-search"]?.reason, "The site said: Sign in");
  } finally {
    delete DRIVERS.records;
    if (before === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", before);
  }
});

Deno.test("reader backend names are distinct across providers and parallel slots, and require a valid reading resource", async () => {
  const codexName = defaultBackendName(
    "reader-1",
    "@josh/genealogy/readers/codex",
    0,
  );
  const claudeName = defaultBackendName(
    "reader-1",
    "@josh/genealogy/readers/claude",
    0,
  );
  const codexSlot2 = defaultBackendName(
    "reader-1",
    "@josh/genealogy/readers/codex",
    1,
  );
  const dashReader = defaultBackendName(
    "reader-a",
    "@josh/genealogy/readers/claude",
    0,
  );
  const underscoreReader = defaultBackendName(
    "reader_a",
    "@josh/genealogy/readers/claude",
    0,
  );
  const maxLenReader = defaultBackendName(
    "r".repeat(64),
    "@josh/genealogy/readers/claude",
    1,
  );
  assertEquals(codexName !== claudeName, true);
  assertEquals(codexName !== codexSlot2, true);
  assertEquals(dashReader !== underscoreReader, true);
  assertEquals(codexName.length <= 58, true);
  assertEquals(codexSlot2.length <= 58, true);
  assertEquals(maxLenReader.length <= 58, true);
  assertEquals(`${maxLenReader}-agent`.length <= 64, true);

  // Explicit behaviorName is preserved across parallel slots (never synthesizes -s2)
  // AND concurrent calls against that shared behaviorName serialize runModel + readModelData
  // so slot B cannot overwrite slot A's reading before slot A reads it back.
  const explicitCalls: string[] = [];
  let latestReading = "";
  const sharedCtx: BackendContext = {
    definition: { name: "reader-1" },
    signal,
    runModel: async (call) => {
      explicitCalls.push(call.name);
      const label = String(call.arguments.prompt);
      // Delay A longer than B so an unlocked interleaving would return [B, B].
      await new Promise((r) => setTimeout(r, label === "A" ? 20 : 2));
      latestReading = `{"transcription":"${label}"}`;
      return { ok: true, resources: [{ name: "reading" }] };
    },
    readModelData: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return [{
        ...item("configured-ocr", "reading", {
          output: latestReading,
          outOfUsage: false,
          sealed: true,
          at: "2026-01-01T00:00:00Z",
        }),
        name: "reading",
      }];
    },
  };
  const explicitChoice = ReaderSettings.parse({
    model: "m-1",
    provider: "behavior",
    modelType: "@example/my-reader",
    behaviorName: "configured-ocr",
  });
  const slot0 = backendFor(explicitChoice, sharedCtx, 0);
  const slot1 = backendFor(explicitChoice, sharedCtx, 1);
  const [ansA, ansB] = await Promise.all([
    slot0.ask({ ...task, prompt: "A" }),
    slot1.ask({ ...task, prompt: "B" }),
  ]);
  assertEquals(explicitCalls, ["configured-ocr", "configured-ocr"]);
  assertEquals([ansA.output, ansB.output], [
    '{"transcription":"A"}',
    '{"transcription":"B"}',
  ]);

  // Non-reading resources or malformed payloads are rejected cleanly.
  const badSpec = reading(
    { provider: "behavior", modelType: "@example/my-reader" },
    () => Promise.resolve({ ok: true, resources: [{ name: "other" }] }),
    () => [{
      ...item("x", "debug", { output: "hi", outOfUsage: false, sealed: true }),
      name: "other",
    }],
  );
  await assertRejects(
    () => badSpec.ask(task),
    Error,
    "saved no reading resource",
  );

  const malformed = reading(
    { provider: "behavior", modelType: "@example/my-reader" },
    () => Promise.resolve({ ok: true, resources: [{ name: "reading" }] }),
    () => [{
      ...item("x", "reading", { wrong: true }),
      name: "reading",
    }],
  );
  await assertRejects(
    () => malformed.ask(task),
    Error,
    "invalid reading resource",
  );
});

Deno.test("third-party Site Contract works across loadSearches, pastSearches, loadHolds, and question.go_cold", async () => {
  const customSite = {
    name: "irish-genealogy",
    modelType: "@example/irish-genealogy/records",
    methods: ["search", "download"],
    searchable: true,
    laneBy: "none" as const,
    methodLanes: {},
    idPrefixLanes: {},
  };
  const at = "2026-12-01T00:00:00Z";
  const searchRec: StoredRecord = {
    modelType: customSite.modelType,
    modelName: "irish-genealogy",
    specName: "search",
    name: "search-murphy-1",
    attributes: {
      fields: { text: "Murphy" },
      url: "https://example.ie/search?q=Murphy",
      by: "agent",
      at,
      status: "complete",
      total: 1,
      hits: [{
        id: "hit-1",
        title: "John Murphy",
        url: "https://example.ie/1",
        isNew: true,
      }],
    },
  };
  const verdictRec: StoredRecord = {
    modelType: customSite.modelType,
    modelName: "irish-genealogy",
    specName: "verdict",
    name: "verdict-hit-1",
    attributes: { id: "hit-1", verdict: "ours", note: "match", by: "a", at },
  };
  const otherInstanceHold: StoredRecord = {
    modelType: customSite.modelType,
    modelName: "other-irish",
    specName: "hold",
    name: "hold-search",
    attributes: { until: "2099-01-01T00:00:00Z" },
  };
  const ownHold: StoredRecord = {
    modelType: customSite.modelType,
    modelName: "irish-genealogy",
    specName: "hold",
    name: "hold-search",
    attributes: { until: "2026-12-02T00:00:00Z" },
  };
  const jobRec: StoredRecord = {
    modelType: "@josh/genealogy/queue",
    modelName: "queue",
    specName: "job",
    name: "job-1",
    attributes: {
      id: "irish-1",
      site: "irish-genealogy",
      method: "search",
      arguments: { text: "Murphy", by: "agent" },
      questions: ["who-is-murphy"],
      urgent: false,
      by: "agent",
      at,
    },
  };
  const stateRec: StoredRecord = {
    modelType: "@josh/genealogy/runner",
    modelName: "runner-irish-genealogy",
    specName: "state",
    name: "state-irish-1",
    attributes: {
      job: "irish-1",
      status: "done",
      tries: 1,
      notBefore: null,
      note: "complete: 1 of 1 saved",
      result: "search-murphy-1",
      at,
    },
  };
  const saved = new Map<string, Data>([[
    "question",
    {
      asks: "Who was Murphy?",
      about: [],
      status: "in_progress",
      note: "",
      claims: [],
      takenBy: "agent",
      takenUntil: "2099-01-01T00:00:00Z",
      at,
    },
  ]]);
  const context = mockContext({
    definition: { name: "who-is-murphy" },
    readResource: (name) => Promise.resolve(saved.get(name) ?? null),
    writeResource: (_, name, data) => {
      saved.set(name, data);
      return Promise.resolve({ name });
    },
    readModelData: (owner) => {
      if (owner === "desk") {
        return Promise.resolve([
          item("desk", "settings", { sites: [customSite] }),
        ]);
      }
      if (owner === "who-is-murphy") {
        return Promise.resolve([
          item("who-is-murphy", "question", saved.get("question")!),
        ]);
      }
      return Promise.resolve([]);
    },
    queryData: (predicate) => {
      if (predicate.includes(customSite.modelType)) {
        if (predicate.includes('"search"')) return Promise.resolve([searchRec]);
        if (predicate.includes('"verdict"')) {
          return Promise.resolve([verdictRec]);
        }
        if (predicate.includes('"hold"')) {
          return Promise.resolve([otherInstanceHold, ownHold]);
        }
      }
      if (predicate.includes('"job"')) return Promise.resolve([jobRec]);
      if (predicate.includes('"state"')) return Promise.resolve([stateRec]);
      return Promise.resolve([]);
    },
  });

  const { searches, verdicts } = await loadSearches(context);
  assertEquals(searches.length, 1);
  assertEquals(verdicts.length, 1);
  const found = pastSearches(
    { name: "Murphy", spellings: [] },
    searches,
    verdicts,
  );
  // Site name comes from modelName ("irish-genealogy"), never the type tail ("records").
  assertEquals(found[0].site, "irish-genealogy");
  assertEquals(found[0].ours, 1);

  // loadHolds isolates multiple instances sharing one modelType.
  const holds = await loadHolds(
    context,
    "irish-genealogy",
    customSite.modelType,
  );
  assertEquals(holds.search, "2026-12-02T00:00:00Z");

  // go_cold attributes the queued search via job.questions + state.result even
  // though searchRec.attributes.question was omitted.
  await question.methods.go_cold.execute(
    question.methods.go_cold.arguments.parse({
      by: "agent",
      why: "No parish books survive",
      warmedBy: "New church registers digitized",
    }),
    context,
  );
  assertEquals(saved.get("question")?.status, "cold");
});

Deno.test("settle treats blocked search without hold as retryable, and desk.assign_investigation serializes admission", async () => {
  const blockedJob = Job.parse({
    id: "j-1",
    site: "custom",
    method: "lookup",
    arguments: { text: "Smith", by: "a" },
    questions: ["q1"],
    urgent: false,
    by: "a",
    at: "2026-01-01T00:00:00Z",
  });
  const settled = settle(
    blockedJob,
    null,
    {
      ok: true,
      saved: [{
        ...item("custom", "search", {
          status: "blocked",
          reason: "captcha",
        }),
        name: "search-1",
      }],
    },
    new Date("2026-01-01T00:01:00Z"),
  );
  assertEquals(settled.status, "waiting");
  assertEquals(settled.tries, 1);

  // desk.assign_investigation enforces maxInvestigations and delegates desk -> question.
  const assignedCalls: Call[] = [];
  const dCtx = mockContextWith(
    DeskSettings.parse({ maxInvestigations: 1 }),
    {
      definition: { name: "desk" },
      readModelData: (owner) =>
        Promise.resolve(
          owner === "q-new"
            ? [item("q-new", "question", {
              asks: "Who?",
              about: ["ann-example"],
              status: "open",
            })]
            : [],
        ),
      queryData: () =>
        Promise.resolve([
          item("q-old", "investigation", {
            mainThread: "m",
            childThread: "c",
            round: 1,
            maxRounds: 6,
            waitingFor: [],
            lastWake: null,
            stopped: null,
            at: "2026-01-01T00:00:00Z",
          }),
          item("q-old", "question", {
            asks: "Other",
            about: ["bob-example"],
            status: "in_progress",
          }),
        ]),
      runModel: (call) => {
        assignedCalls.push(call);
        return Promise.resolve({ ok: true, resources: [] });
      },
    },
  );
  await assertRejects(
    () =>
      desk.methods.assign_investigation.execute(
        {
          question: "q-new",
          mainThread: "m",
          childThread: "c2",
          maxRounds: 6,
        },
        dCtx,
      ),
    Error,
    "Already investigating q-old",
  );
  assertEquals(assignedCalls.length, 0);

  // With capacity available, desk writes a reservation and delegates unidirectionally.
  const writtenReservations: string[] = [];
  const okCtx = {
    ...dCtx,
    globalArgs: DeskSettings.parse({ maxInvestigations: 2 }),
    writeResource: (spec: string, name: string) => {
      if (spec === "reservation") writtenReservations.push(name);
      return Promise.resolve({ name });
    },
  };
  await desk.methods.assign_investigation.execute(
    {
      question: "q-new",
      mainThread: "m",
      childThread: "c2",
      maxRounds: 6,
    },
    okCtx,
  );
  assertEquals(writtenReservations, ["reservation-q-new"]);
  assertEquals(assignedCalls, [{
    modelType: "@josh/genealogy/question",
    name: "q-new",
    method: "assign",
    arguments: {
      mainThread: "m",
      childThread: "c2",
      maxRounds: 6,
    },
  }]);
});

Deno.test("go_cold rejects zero-resource jobs without a saved search and accepts custom search methods", async () => {
  const customSite = {
    name: "custom-arch",
    modelType: "@example/custom/records",
    methods: ["lookup", "download"],
    searchable: true,
    laneBy: "none" as const,
    methodLanes: {},
    idPrefixLanes: {},
  };
  const at = "2026-12-01T00:00:00Z";
  const qState: Data = {
    asks: "Who?",
    about: [],
    status: "in_progress",
    note: "",
    claims: [],
    takenBy: "agent",
    takenUntil: "2099-01-01T00:00:00Z",
    at,
  };
  const jobRec: StoredRecord = {
    modelType: "@josh/genealogy/queue",
    modelName: "queue",
    specName: "job",
    name: "job-lookup",
    attributes: {
      id: "lookup-1",
      site: "custom-arch",
      method: "lookup",
      arguments: { text: "Smith", by: "agent" },
      questions: ["q-custom"],
      urgent: false,
      by: "agent",
      at,
    },
  };
  const emptyStateRec: StoredRecord = {
    modelType: "@josh/genealogy/runner",
    modelName: "runner-custom-arch",
    specName: "state",
    name: "state-lookup-1",
    attributes: {
      job: "lookup-1",
      status: "done",
      tries: 1,
      notBefore: null,
      note: "already saved",
      result: null,
      at,
    },
  };
  let savedSearchesList: StoredRecord[] = [];
  const ctx = mockContext({
    definition: { name: "q-custom" },
    readResource: (name) =>
      Promise.resolve(name === "question" ? qState : null),
    readModelData: (owner) => {
      if (owner === "desk") {
        return Promise.resolve([
          item("desk", "settings", { sites: [customSite] }),
        ]);
      }
      if (owner === "q-custom") {
        return Promise.resolve([item("q-custom", "question", qState)]);
      }
      return Promise.resolve([]);
    },
    queryData: (predicate) => {
      if (predicate.includes('"search"')) {
        return Promise.resolve(savedSearchesList);
      }
      if (predicate.includes('"job"')) return Promise.resolve([jobRec]);
      if (predicate.includes('"state"')) {
        return Promise.resolve([emptyStateRec]);
      }
      return Promise.resolve([]);
    },
  });
  // Without a real completed search resource on custom-arch, go_cold refuses.
  await assertRejects(
    () =>
      question.methods.go_cold.execute(
        question.methods.go_cold.arguments.parse({
          by: "agent",
          why: "Exhausted",
          warmedBy: "New indexes",
        }),
        ctx,
      ),
    Error,
    "custom-arch",
  );
  // Another question's Jones search on the same site must NOT credit a Smith lookup.
  savedSearchesList = [{
    modelType: customSite.modelType,
    modelName: "custom-arch",
    specName: "search",
    name: "search-jones",
    attributes: {
      fields: { text: "Jones" },
      url: "https://example.org",
      by: "agent",
      at,
      status: "complete",
      total: 0,
      hits: [],
    },
  }];
  await assertRejects(
    () =>
      question.methods.go_cold.execute(
        question.methods.go_cold.arguments.parse({
          by: "agent",
          why: "Exhausted",
          warmedBy: "New indexes",
        }),
        ctx,
      ),
    Error,
    "custom-arch",
  );
  // Once a matching completed Smith search exists on custom-arch, the custom lookup qualifies.
  savedSearchesList.push({
    modelType: customSite.modelType,
    modelName: "custom-arch",
    specName: "search",
    name: "search-smith",
    attributes: {
      fields: { text: "Smith" },
      url: "https://example.org",
      by: "agent",
      at,
      status: "complete",
      total: 0,
      hits: [],
    },
  });
  await question.methods.go_cold.execute(
    question.methods.go_cold.arguments.parse({
      by: "agent",
      why: "Exhausted",
      warmedBy: "New indexes",
    }),
    ctx,
  );
});
