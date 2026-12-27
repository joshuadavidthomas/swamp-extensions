import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import type { Context, StoredRecord } from "./_lib/runtime.ts";
import type { DeskSettings } from "./_lib/desk_settings.ts";
import { itemOf, readyToWake } from "./_lib/investigation.ts";
import { Job, type State } from "./_lib/jobs.ts";
import { allPagesIn, Filing } from "./_lib/queue_data.ts";
import { problemsIn } from "./_lib/codex.ts";
import { behavior as desk } from "./desk.ts";
import { behavior as familysearch } from "./familysearch.ts";
import { behavior as queue } from "./queue.ts";
import { behavior as question } from "./question.ts";
import { stillToRead, worthReading } from "./_lib/to_read.ts";
import { type Attempt, shouldRead } from "./reader.ts";

const NOW = new Date();
const minutes = (n: number) => new Date(+NOW + n * 60_000).toISOString();
const item = (
  modelName: string,
  specName: string,
  attributes: Record<string, unknown>,
  type = "record",
): StoredRecord => ({
  name: specName,
  specName,
  modelName,
  modelType: `@josh/genealogy/${type}`,
  attributes,
});
const job = (id: string, over = {}) =>
  Job.parse({
    id,
    site: "fold3",
    method: "download",
    arguments: { id },
    questions: ["who"],
    urgent: false,
    by: "a",
    at: minutes(-60),
    ...over,
  });
const filed = (id: string, record = "will") =>
  job(id, { fileAs: { record, title: "A will" } });
const state = (id: string, over: Partial<State> = {}): State => ({
  job: id,
  status: "done",
  tries: 1,
  notBefore: null,
  note: "saved",
  result: null,
  at: minutes(-5),
  ...over,
});
const cited = (over = {}) =>
  item("will", "citation", { title: "A will", form: "image", ...over });
const scan = (id: string) =>
  item("will", "scanInfo", { file: `fold3-${id}.jpg` });
const reading = (reader: string, over = {}) =>
  item("will", "reading", {
    reader,
    text: "x",
    blind: true,
    at: minutes(-4),
    ...over,
  });

Deno.test("an investigator is woken by news, not by a pause or half the work", () => {
  const at = (j: Job, s: State | null, due = "", record: StoredRecord[] = []) =>
    itemOf(j, s, due, record, [], NOW);
  const done = at(job("1"), state("1"));
  const retry = at(job("2"), null, minutes(8));
  const paused = at(job("3"), null, minutes(200));
  assertEquals(readyToWake([done], NOW), true);
  assertEquals(readyToWake([done, retry], NOW), false);
  assertEquals(readyToWake([done, paused], NOW), true);
  assertEquals(readyToWake([paused], NOW), false);

  const half = [cited(), scan("4"), reading("a")];
  const stage = (record: StoredRecord[], over = {}, failed: string[] = []) =>
    itemOf(filed("4"), state("4", over), "", record, failed, NOW).stage;
  assertEquals(stage([]), "reading");
  assertEquals(stage(half), "reading");
  assertEquals(stage([...half, reading("b")]), "finished");
  assertEquals(stage(half, {}, ["too many pages"]), "finished");
  assertEquals(stage(half, { at: minutes(-180) }), "finished");
  // One laid out for the main thread gets the night, but not for ever.
  const overnight = (hours: number) =>
    itemOf(
      filed("4"),
      state("4", { at: minutes(-60 * hours) }),
      "",
      half,
      [],
      NOW,
      true,
    ).stage;
  assertEquals([overnight(11), overnight(13)], ["reading", "finished"]);
});

Deno.test("a second reader reads only what needs one, and nobody reads twice", () => {
  const will = [cited(), scan("4")];
  const print = [cited({ legibility: "clear_print" }), scan("4")];
  const go = (
    data: StoredRecord[],
    pass: 1 | 2,
    attempt: Partial<Attempt> | null = null,
  ) =>
    shouldRead(
      data,
      `r${pass}`,
      pass,
      attempt && {
        record: "will",
        tries: 1,
        notBefore: null,
        gaveUp: false,
        error: "",
        at: minutes(-1),
        ...attempt,
      },
      NOW.toISOString(),
    );
  assertEquals([go(will, 1), go(will, 2)], [true, true]);
  assertEquals([go(print, 1), go(print, 2)], [true, false]);
  const unsure = [...print, reading("r1", { hard: true })];
  assertEquals([go(unsure, 1), go(unsure, 2)], [false, true]);
  const seen = [...will, reading("r9", { blind: false }), reading("r2")];
  // Whichever model it used last time, it has had its turn.
  assertEquals(go([...will, reading("r1 (some model)")], 1), false);
  assertEquals([go(seen, 1), go(seen, 2)], [true, false]);
  assertEquals(go([cited()], 1), false);
  assertEquals(go(will, 1, { notBefore: minutes(5) }), false);
  assertEquals(go(will, 1, { gaveUp: true }), false);
  const disputed = [...will, item("will", "dispute", { at: minutes(0) })];
  assertEquals(go(disputed, 1, { gaveUp: true }), true);
});

Deno.test("a record is read only when all its pages are in", () => {
  const jobs = [filed("1"), filed("2")];
  const filings = new Map<string, Filing>();
  const ready = (states: State[], ...scans: string[]) =>
    allPagesIn(
      "will",
      jobs,
      new Map(states.map((s) => [s.job, s])),
      filings,
      scans.map(scan),
    );
  assertEquals(ready([state("1")], "1"), false);
  assertEquals(ready([state("1"), state("2")], "1"), false);
  assertEquals(ready([state("1"), state("2")], "1", "2"), true);
  assertEquals(
    ready([state("1"), state("2", { status: "gave_up" })], "1"),
    true,
  );
  const failed = { record: "will", job: "2", error: "no", at: minutes(-1) };
  const both = [state("1"), state("2")];
  filings.set("2", Filing.parse(failed));
  assertEquals(ready(both, "1"), false);
  filings.set("2", Filing.parse({ ...failed, gaveUp: true }));
  assertEquals(ready(both, "1"), true);
  // Downloaded again since, so it gets another chance.
  assertEquals(
    ready([state("1"), state("2", { at: minutes(0) })], "1"),
    false,
  );
  // Saved by hand while the site refuses, so nobody waits for the download.
  const byHand = item("will", "scanInfo", { file: "2.jpg" });
  const waiting = new Map([["1", state("1")]]);
  assertEquals(
    allPagesIn("will", jobs, waiting, new Map(), [scan("1"), byHand]),
    true,
  );
  assertEquals(
    allPagesIn("will", jobs, waiting, new Map(), [byHand]),
    false,
  );
});

Deno.test("readers find scans attached by hand, but leave a bulk import alone", () => {
  const on = (name: string, read?: boolean): [string, StoredRecord[]] => [
    name,
    [item(name, "scanInfo", { file: "a.jpg", read })],
  ];
  const records = new Map([
    on("attached"),
    on("imported", false),
    on("cited", false),
    on("will"),
  ]);
  assertEquals(worthReading([filed("1")], ["cited", "gone"], records), [
    "will",
    "cited",
    "attached",
  ]);
  const kept = job("2", {
    fileAs: { record: "cited", title: "A page", read: false },
  });
  assertEquals(worthReading([kept], [], records), ["attached", "will"]);
  assertEquals(worthReading([kept], ["cited"], records)[0], "cited");
  // Print stored for later is read when there is time. Handwriting is not.
  const print = item("cited", "citation", {
    title: "A page",
    form: "image",
    legibility: "clear_print",
  });
  records.get("cited")!.push(print);
  assertEquals(worthReading([kept], [], records), [
    "attached",
    "will",
    "cited",
  ]);
  assertEquals(stillToRead([kept], [], records), ["cited"]);
});

Deno.test("a queued download can be stored without being read", async () => {
  const asked: Record<string, unknown>[] = [];
  const context = {
    definition: { name: "desk" },
    globalArgs: {},
    readResource: () => Promise.resolve(null),
    writeResource: (_: string, name: string) => Promise.resolve({ name }),
    readModelData: () => Promise.resolve([]),
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"')
          ? [item(
            "queue",
            "job",
            job("1", { fileAs: { record: "p", title: "A page", read: false } }),
            "queue",
          )]
          : q.includes('"state"')
          ? [item("runner-fold3", "state", state("1"), "runner")]
          : [],
      ),
    runModel: (run: { method: string; arguments: Record<string, unknown> }) => {
      asked.push(run.arguments);
      return Promise.resolve({ ok: true, resources: [] });
    },
  } as unknown as Context<DeskSettings>;
  await desk.methods.run_errands.execute(
    {},
    context as unknown as Parameters<
      typeof desk.methods.run_errands.execute
    >[1],
  );
  assertEquals(asked, [
    {
      title: "A page",
      legibility: "handwritten",
      visibility: "private",
      url: undefined,
      form: "image",
    },
    { download: { site: "fold3", id: "1" }, read: false },
  ]);
});

Deno.test("a filed download says who it may be about, apart from its citation", async () => {
  const file = async (record: StoredRecord[]) => {
    const ran: [string, Record<string, unknown>][] = [];
    const fileAs = { record: "p", title: "A page", mayBeAbout: ["ann"] };
    const context = {
      definition: { name: "desk" },
      globalArgs: {},
      readResource: () => Promise.resolve(null),
      writeResource: (_: string, name: string) => Promise.resolve({ name }),
      readModelData: (name: string) =>
        Promise.resolve(name === "p" ? record : []),
      queryData: (q: string) =>
        Promise.resolve(
          q.includes('"job"')
            ? [item("queue", "job", job("1", { fileAs }), "queue")]
            : q.includes('"state"')
            ? [item("runner-fold3", "state", state("1"), "runner")]
            : [],
        ),
      runModel: (
        run: { method: string; arguments: Record<string, unknown> },
      ) => {
        ran.push([run.method, run.arguments]);
        return Promise.resolve({ ok: true, resources: [] });
      },
    } as unknown as Context<DeskSettings>;
    await desk.methods.run_errands.execute(
      {},
      context as unknown as Parameters<
        typeof desk.methods.run_errands.execute
      >[1],
    );
    return ran;
  };
  const ran = await file([]);
  assertEquals(ran.map(([method]) => method), [
    "cite",
    "may_be_about",
    "attach",
  ]);
  assertEquals("mayBeAbout" in ran[0][1], false);
  assertEquals(ran[1][1], { people: ["ann"], by: "a", evenIfUnknown: true });
  // The next page of it doesn't undo a correction.
  const corrected = [
    cited(),
    item("p", "mayBeAbout", { people: ["mary"], by: "b" }),
  ];
  assertEquals((await file(corrected)).map(([method]) => method), ["attach"]);
});

Deno.test("a download that can't be filed is tried a few times, then left", async () => {
  const saved: Record<string, Record<string, unknown>> = {};
  let runs = 0;
  const context = {
    definition: { name: "desk" },
    globalArgs: {},
    readResource: (name: string) => Promise.resolve(saved[name] ?? null),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: () => Promise.resolve([]),
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"')
          ? [item("queue", "job", filed("1"), "queue")]
          : q.includes('"state"')
          ? [item("runner-fold3", "state", state("1"), "runner")]
          : q.includes('"filing"')
          ? Object.values(saved).filter((f) => "job" in f).map((f) =>
            item("desk", "filing", f, "desk")
          )
          : [],
      ),
    runModel: () => {
      runs++;
      return Promise.resolve({ ok: false, error: { message: "bad file" } });
    },
  } as unknown as Context<DeskSettings>;
  const errands = () => desk.methods.run_errands.execute({}, context);
  await errands();
  await errands();
  assertEquals(runs, 1);
  for (let i = 0; i < 5; i++) {
    saved["filing-1"].notBefore = null;
    await errands();
  }
  assertEquals([runs, saved["filing-1"].gaveUp], [4, true]);
});

Deno.test("what to look into next covers the dead ends of every root", async () => {
  const saved: Record<string, Record<string, unknown>> = {};
  const end = (person: string, roots: string[], over = {}) => ({
    person,
    name: person,
    roots,
    rank: "hot",
    why: "Recent",
    investigating: false,
    ...over,
  });
  const context = {
    definition: { name: "desk" },
    globalArgs: { maxInvestigations: 2 },
    readResource: () => Promise.resolve(null),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: (name: string) =>
      Promise.resolve(
        name === "tree"
          ? [item("tree", "tree", {
            deadEnds: [
              end("busy", ["me"], { investigating: true }),
              end("her-dad", ["wife"]),
              end("cold", ["me"], { rank: "cold" }),
              end("mum", ["me"]),
              end("third", ["me"]),
            ],
          }, "tree")]
          : [],
      ),
    queryData: () => Promise.resolve([]),
  } as unknown as Context<DeskSettings>;
  await desk.methods.where_are_we.execute({}, context);
  assertEquals(
    (saved.summary.nextUp as { person: string }[]).map((n) => n.person),
    ["her-dad", "mum"],
  );
});

Deno.test("Codex's own error is what gets reported", () => {
  assertEquals(
    problemsIn(
      'noise\n{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"usage limit"}}',
    ),
    "usage limit",
  );
});

/** A question whose investigator waits for one finished job. */
function waiting(
  mainNow: string,
  dead = false,
  notifier: Record<string, unknown> = { kind: "t3code" },
  repository?: string,
) {
  const saved: Record<string, Record<string, unknown>> = {
    investigation: {
      mainThread: "main-1",
      childThread: "child",
      round: 1,
      maxRounds: 3,
      waitingFor: ["1"],
      lastWake: null,
      stopped: null,
      at: "",
    },
  };
  const sent: string[] = [];
  const context = {
    repoDir: "/family",
    definition: { name: "who" },
    readResource: (name: string) => Promise.resolve(saved[name] ?? null),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: (name: string) =>
      Promise.resolve(
        name === "desk"
          ? [
            item("desk", "desk", { mainThread: mainNow }),
            item("desk", "settings", { notifier, repository }),
          ]
          : [],
      ),
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"')
          ? [item("queue", "job", job("1"), "queue")]
          : q.includes('"state"')
          ? [item("runner-fold3", "state", state("1"), "runner")]
          : [],
      ),
    runModel: ({ arguments: a }: { arguments: Record<string, unknown> }) => {
      if (dead && a.threadId === "child") {
        return Promise.resolve({ ok: false, error: { message: "no thread" } });
      }
      assertEquals(String(a.prompt).includes("in /family."), true);
      sent.push(String(a.threadId));
      return Promise.resolve({ ok: true, resources: [] });
    },
  } as unknown as Context;
  return {
    saved,
    sent,
    wake: () => question.methods.wake.execute({}, context),
  };
}

Deno.test("each batch of results wakes the investigator once", async () => {
  const { saved, sent, wake } = waiting("main-1");
  await wake();
  await wake();
  assertEquals(sent, ["child"]);
  assertEquals([saved.investigation.round, saved.investigation.waitingFor], [
    2,
    [],
  ]);
});

Deno.test("a wake message names the folder agents can run Swamp in", async () => {
  const note = async (repository?: string) => {
    const { saved, wake } = waiting(
      "main-1",
      false,
      { kind: "none" },
      repository,
    );
    await wake();
    return (saved.investigation.lastWake as unknown as { note: string }).note;
  };
  assertEquals((await note()).endsWith("in /family."), true);
  assertEquals((await note("/work")).endsWith("in /work."), true);
});

Deno.test("results go to the main thread when the investigator is gone", async () => {
  const gone = waiting("main-1", true);
  await gone.wake();
  assertEquals(gone.sent, ["main-1"]);
  const moved = waiting("main-2");
  await moved.wake();
  assertEquals(moved.sent, ["main-2"]);
  // Nobody is working on it now, so it doesn't use up a place.
  assertEquals(
    [gone, moved].map((w) => typeof w.saved.investigation.stopped),
    ["string", "string"],
  );
});

Deno.test("opening a FamilySearch page respects saved pages and pauses", async () => {
  const open = (saved: Record<string, unknown>) =>
    familysearch.methods.open_page.execute(
      { ark: "3:1:AAAA-BBBB", again: false },
      {
        readResource: (name: string) => Promise.resolve(saved[name] ?? null),
      } as unknown as Context,
    );
  assertEquals(await open({ "page-3-1-aaaa-bbbb": {} }), { dataHandles: [] });
  await assertRejects(
    () =>
      open({
        "hold-search": {
          until: minutes(10),
          minutes: 15,
          reason: "r",
          at: minutes(-5),
        },
      }),
    Error,
    "No search here until",
  );
});

Deno.test("a FamilySearch image is saved once, and waits while downloads are paused", async () => {
  const get = (saved: Record<string, unknown>) =>
    familysearch.methods.download.execute(
      { id: "3:1:AAAA-BBBB", by: "test" },
      {
        readResource: (name: string) => Promise.resolve(saved[name] ?? null),
      } as unknown as Context,
    );
  assertEquals(
    await get({ "download-3-1-aaaa-bbbb": { status: "saved" } }),
    { dataHandles: [] },
  );
  await assertRejects(
    () =>
      get({
        "hold-download": {
          until: minutes(10),
          minutes: 15,
          reason: "r",
          at: minutes(-5),
        },
      }),
    Error,
    "No download here until",
  );
  await assertRejects(
    () => get({ "rest-download": { until: minutes(3) } }),
    Error,
    "We space them out",
  );
});

Deno.test("reprioritize updates urgent only on waiting jobs", async () => {
  const saved: Record<string, Record<string, unknown>> = {};
  const waitingJob = job("w1", { urgent: true });
  const doneJob = job("d1", { urgent: true });
  const context = {
    definition: { name: "queue" },
    globalArgs: {},
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"')
          ? [
            item("queue", "job", waitingJob, "queue"),
            item("queue", "job", doneJob, "queue"),
          ]
          : q.includes('"state"')
          ? [item("runner-fold3", "state", state("d1"), "runner")]
          : [],
      ),
  } as unknown as Context;
  const res = await queue.methods.reprioritize.execute(
    { ids: ["w1", "d1", "missing"], urgent: false },
    context,
  );
  assertEquals(res.dataHandles.map((h) => h.name), ["job-w1"]);
  assertEquals(saved["job-w1"].urgent, false);
});

Deno.test("queue.add rejects fileAs.record longer than 64 characters and rename_record fixes an existing job", async () => {
  const longName = "np-" + "a".repeat(64);
  const existing = job("np-1", {
    site: "newspapers-com",
    method: "download",
    arguments: { id: "249905180", by: "test" },
    fileAs: {
      record: longName,
      title: "Test",
      category: "article",
      legibility: "handwritten",
      visibility: "private",
    },
  });
  const saved: Record<string, Record<string, unknown>> = {};
  const context = {
    definition: { name: "queue" },
    globalArgs: {},
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"') ? [item("queue", "job", existing, "queue")] : [],
      ),
  } as unknown as Context;

  await assertRejects(
    () =>
      queue.methods.add.execute(
        {
          by: "test",
          jobs: [{
            site: "newspapers-com",
            method: "download",
            arguments: { id: "999" },
            urgent: false,
            fileAs: {
              record: longName,
              title: "Test",
              category: "article",
              legibility: "handwritten",
              visibility: "private",
            },
          }],
        },
        context,
      ),
    Error,
    "at most 64",
  );

  const renamed = await queue.methods.rename_record.execute(
    { id: "np-1", record: "np-short-name-249905180" },
    context,
  );
  assertEquals(renamed.dataHandles.map((h) => h.name), ["job-np-1"]);
  assertEquals(
    (saved["job-np-1"].fileAs as Record<string, unknown>).record,
    "np-short-name-249905180",
  );
});

Deno.test("desk.run_errands records a filing error instead of crashing when runModel throws", async () => {
  const saved: Record<string, Record<string, unknown>> = {};
  const bad = job("bad-1", {
    site: "newspapers-com",
    method: "download",
    arguments: { id: "249905180", by: "test" },
    fileAs: {
      record: "np-" + "x".repeat(64),
      title: "Test",
      category: "article",
      legibility: "handwritten",
      visibility: "private",
    },
  });
  const context = {
    definition: { name: "desk" },
    globalArgs: {},
    readResource: () => Promise.resolve(null),
    readModelData: () => Promise.resolve([]),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: (q: string) =>
      Promise.resolve(
        q.includes('"job"')
          ? [item("queue", "job", bad, "queue")]
          : q.includes('"state"')
          ? [item("runner-newspapers-com", "state", state("bad-1"), "runner")]
          : [],
      ),
    runModel: () =>
      Promise.reject(
        new Error("Definition name must be at most 64 characters."),
      ),
  } as unknown as Context;

  await desk.methods.run_errands.execute(
    {},
    context as unknown as Parameters<
      typeof desk.methods.run_errands.execute
    >[1],
  );
  assertEquals(
    saved["filing-bad-1"].error,
    "Definition name must be at most 64 characters.",
  );
  assertEquals(saved["filing-bad-1"].tries, 1);
});
