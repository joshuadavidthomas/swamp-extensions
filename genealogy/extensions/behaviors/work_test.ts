import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { z } from "npm:zod@4";
import type {
  Context,
  JsonRecord,
  StoredRecord,
} from "../../_shared/runtime.ts";
import { DeskSettings } from "../../_shared/desk_settings.ts";
import { itemOf, readyToWake } from "../../_shared/investigation.ts";
import { Job, type State } from "../../_shared/jobs.ts";
import { allPagesIn, Filing } from "../../_shared/queue_data.ts";
import { problemsIn } from "../../readers/codex/extensions/behaviors/codex.ts";
import { behavior as archiveOrg } from "../../archives/archive-org/extensions/behaviors/archive_org.ts";
import { behavior as blmLand } from "../../archives/blm-land/extensions/behaviors/blm_land.ts";
import { behavior as census1950 } from "../../archives/census-1950/extensions/behaviors/census_1950.ts";
import { behavior as desk } from "./desk.ts";
import { behavior as familysearch } from "../../archives/familysearch/extensions/behaviors/familysearch.ts";
import { behavior as findagrave } from "../../archives/findagrave/extensions/behaviors/findagrave.ts";
import { behavior as fold3 } from "../../archives/fold3/extensions/behaviors/fold3.ts";
import { behavior as libraryOfVirginia } from "../../archives/library-of-virginia/extensions/behaviors/library_of_virginia.ts";
import { behavior as locNewspapers } from "../../archives/loc-newspapers/extensions/behaviors/loc_newspapers.ts";
import { behavior as missouriHeritage } from "../../archives/missouri-heritage/extensions/behaviors/missouri_heritage.ts";
import { behavior as nationalArchives } from "../../archives/national-archives/extensions/behaviors/national_archives.ts";
import { behavior as newspapersCom } from "../../archives/newspapers-com/extensions/behaviors/newspapers_com.ts";
import { behavior as queue } from "./queue.ts";
import { behavior as runner } from "./runner.ts";
import { behavior as question } from "./question.ts";
import { behavior as searchHistory } from "./search_history.ts";
import { behavior as webArchive } from "./web_archive.ts";
import { searchName } from "../../_shared/site.ts";
import { ManualSavedSearch, SavedSearch } from "../../_shared/saved_search.ts";
import { SITE_PRESETS } from "../../_shared/site_registry.ts";
import { stillToRead, worthReading } from "../../_shared/to_read.ts";
import { type Attempt, shouldRead } from "./reader.ts";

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
const mockContext = (overrides: Partial<Context> = {}): Context =>
  mockContextWith({}, overrides);
const deskContext = (
  overrides: Partial<Context<DeskSettings>> = {},
  settings: JsonRecord = {},
): Context<DeskSettings> =>
  mockContextWith(DeskSettings.parse(settings), {
    definition: { name: "desk" },
    ...overrides,
  });

const NOW = new Date();
const minutes = (n: number) =>
  new Date(NOW.getTime() + n * 60_000).toISOString();
const queryBy = (
  routes: [string, StoredRecord[] | (() => StoredRecord[])][],
) =>
(q: string) => {
  for (const [needle, value] of routes) {
    if (q.includes(needle)) {
      return Promise.resolve(Array.isArray(value) ? value : value());
    }
  }
  return Promise.resolve([]);
};
const item = (
  modelName: string,
  specName: string,
  attributes: JsonRecord,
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
  const asked: JsonRecord[] = [];
  const context = deskContext({
    queryData: queryBy([
      ['"job"', [item(
        "queue",
        "job",
        job("1", { fileAs: { record: "p", title: "A page", read: false } }),
        "queue",
      )]],
      ['"state"', [item("runner-fold3", "state", state("1"), "runner")]],
    ]),
    runModel: (run) => {
      asked.push(run.arguments);
      return Promise.resolve({ ok: true, resources: [] });
    },
  });
  await desk.methods.run_errands.execute({}, context);
  assertEquals(asked, [
    {
      title: "A page",
      legibility: "handwritten",
      visibility: "private",
      url: undefined,
      form: "image",
    },
    {
      download: {
        site: "fold3",
        id: "1",
        modelType: "@josh/genealogy/archives/fold3",
      },
      read: false,
    },
  ]);
});

Deno.test("a filed download says who it may be about, apart from its citation", async () => {
  const file = async (record: StoredRecord[]) => {
    const ran: [string, JsonRecord][] = [];
    const fileAs = { record: "p", title: "A page", mayBeAbout: ["ann"] };
    const context = deskContext({
      readModelData: (name) => Promise.resolve(name === "p" ? record : []),
      queryData: queryBy([
        ['"job"', [item("queue", "job", job("1", { fileAs }), "queue")]],
        ['"state"', [item("runner-fold3", "state", state("1"), "runner")]],
      ]),
      runModel: (run) => {
        ran.push([run.method, run.arguments]);
        return Promise.resolve({ ok: true, resources: [] });
      },
    });
    await desk.methods.run_errands.execute({}, context);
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
  const saved: Record<string, JsonRecord> = {};
  let runs = 0;
  const context = deskContext({
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: queryBy([
      ['"job"', [item("queue", "job", filed("1"), "queue")]],
      ['"state"', [item("runner-fold3", "state", state("1"), "runner")]],
      [
        '"filing"',
        () =>
          Object.values(saved).filter((f) => "job" in f).map((f) =>
            item("desk", "filing", f, "desk")
          ),
      ],
    ]),
    runModel: () => {
      runs++;
      return Promise.resolve({ ok: false, error: { message: "bad file" } });
    },
  });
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
  const saved: Record<string, JsonRecord> = {};
  const end = (person: string, roots: string[], over = {}) => ({
    person,
    name: person,
    roots,
    rank: "hot",
    why: "Recent",
    investigating: false,
    ...over,
  });
  const context = deskContext({
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: (name) =>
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
  }, { maxInvestigations: 2 });
  await desk.methods.where_are_we.execute({}, context);
  assertEquals(
    (saved.summary.nextUp as { person: string }[]).map((n) => n.person),
    ["her-dad", "mum"],
  );
  assertEquals(saved.summary.nextUpTruncated, true);
  assertEquals(saved.summary.untouchedTruncated, false);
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
  notifier: JsonRecord = { kind: "t3code" },
  repository?: string,
) {
  const saved: Record<string, JsonRecord> = {};
  saved.investigation = {
    mainThread: "main-1",
    childThread: "child",
    round: 1,
    maxRounds: 3,
    waitingFor: ["1"],
    lastWake: null,
    stopped: null,
    at: "",
  };
  const sent: string[] = [];
  const context = mockContext({
    repoDir: "/family",
    definition: { name: "who" },
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    readModelData: (name) =>
      Promise.resolve(
        name === "desk"
          ? [
            item("desk", "desk", { mainThread: mainNow }),
            item("desk", "settings", { notifier, repository }),
          ]
          : [],
      ),
    queryData: queryBy([
      ['"job"', [item("queue", "job", job("1"), "queue")]],
      ['"state"', [item("runner-fold3", "state", state("1"), "runner")]],
    ]),
    runModel: ({ arguments: a }) => {
      if (dead && a.threadId === "child") {
        return Promise.resolve({ ok: false, error: { message: "no thread" } });
      }
      assertEquals(String(a.prompt).includes("in /family."), true);
      sent.push(String(a.threadId));
      return Promise.resolve({ ok: true, resources: [] });
    },
  });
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
    return z.object({ note: z.string() }).parse(saved.investigation.lastWake)
      .note;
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
    [gone, moved].map((w) =>
      z.string().safeParse(w.saved.investigation.stopped).success
    ),
    [true, true],
  );
});

Deno.test("opening a FamilySearch page respects saved pages and pauses", async () => {
  const open = (saved: Record<string, JsonRecord>) =>
    familysearch.methods.open_page.execute(
      { ark: "3:1:AAAA-BBBB", again: false },
      mockContext({
        readResource: (name) => Promise.resolve(saved[name] ?? null),
      }),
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
  const get = (saved: Record<string, JsonRecord>) =>
    familysearch.methods.download.execute(
      { id: "3:1:AAAA-BBBB", by: "test" },
      mockContext({
        readResource: (name) => Promise.resolve(saved[name] ?? null),
      }),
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
  const saved: Record<string, JsonRecord> = {};
  const waitingJob = job("w1", { urgent: true });
  const doneJob = job("d1", { urgent: true });
  const context = mockContext({
    definition: { name: "queue" },
    readModelData: (name) =>
      Promise.resolve(
        name === "desk"
          ? [item("desk", "settings", { sites: ["newspapers-com"] })]
          : [],
      ),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: queryBy([
      ['"job"', [
        item("queue", "job", waitingJob, "queue"),
        item("queue", "job", doneJob, "queue"),
      ]],
      ['"state"', [item("runner-fold3", "state", state("d1"), "runner")]],
    ]),
  });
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
  const saved: Record<string, JsonRecord> = {};
  const context = mockContext({
    definition: { name: "queue" },
    readModelData: (name) =>
      Promise.resolve(
        name === "desk"
          ? [item("desk", "settings", { sites: ["newspapers-com"] })]
          : [],
      ),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: (q) =>
      Promise.resolve(
        q.includes('"job"') ? [item("queue", "job", existing, "queue")] : [],
      ),
  });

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
    (saved["job-np-1"].fileAs as JsonRecord).record,
    "np-short-name-249905180",
  );
});

Deno.test("desk.run_errands records a filing error instead of crashing when runModel throws", async () => {
  const saved: Record<string, JsonRecord> = {};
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
  const context = deskContext({
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: queryBy([
      ['"job"', [item("queue", "job", bad, "queue")]],
      [
        '"state"',
        [item("runner-newspapers-com", "state", state("bad-1"), "runner")],
      ],
    ]),
    runModel: () =>
      Promise.reject(
        new Error("Definition name must be at most 64 characters."),
      ),
  });

  await desk.methods.run_errands.execute({}, context);
  assertEquals(
    saved["filing-bad-1"].error,
    "Definition name must be at most 64 characters.",
  );
  assertEquals(saved["filing-bad-1"].tries, 1);
});

Deno.test("a bad settlement never holds up another record or a search wake", async () => {
  const records = ["broken", "throws", "refused", "works", "hard"].flatMap((
    name,
  ) =>
    [
      cited(),
      scan("4"),
      reading("reader-1"),
      reading("reader-2", {
        hard: name === "hard",
        blind: name === "broken" ? "yes" : true,
      }),
    ].map((d) => ({ ...d, modelName: name }))
  );
  const ran: string[] = [];
  const context = deskContext({
    writeResource: () => Promise.resolve({ name: "settings" }),
    queryData: queryBy([
      ['/record"', records],
      ['/question"', [item("who", "investigation", {
        childThread: "child",
        mainThread: "main",
        stopped: null,
        waitingFor: ["1"],
        round: 1,
        at: minutes(-20),
        lastWake: null,
      }, "question")]],
      ['"job"', [
        item(
          "queue",
          "job",
          job("1", { method: "search", site: "newspapers-com" }),
          "queue",
        ),
      ]],
      ['"state"', [item("runner", "state", state("1"), "runner")]],
    ]),
    runModel: ({ name, method, arguments: args }) => {
      ran.push(`${name} ${method} ${args.by ?? ""}`.trim());
      if (name === "throws") throw new Error("busy");
      return Promise.resolve(
        name === "refused"
          ? { ok: false, error: { message: "busy" } }
          : { ok: true, resources: [] },
      );
    },
  });
  await desk.methods.run_errands.execute({}, context);
  assertEquals(ran, [
    "throws settle auto-settle",
    "refused settle auto-settle",
    "works settle auto-settle",
    "who wake",
  ]);
});

Deno.test("the desk counts all untouched searches and lists the oldest 25 by saved name", async () => {
  const statusFor = (n: number) => {
    if (n === 0) return "blocked";
    if (n === 1) return "failed";
    if (n === 4) return "partial";
    return "complete";
  };
  const searches = Array.from({ length: 30 }, (_, n) => ({
    ...item("familysearch", "search", {
      at: minutes(n),
      status: statusFor(n),
      hits: n === 2 ? [] : [{ id: String(n) }, { id: "shared" }],
      question: "who",
    }, "familysearch"),
    name: "s-" + n,
  })).reverse();
  const saved: Record<string, JsonRecord> = {};
  const context = deskContext({
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    writeResource: (_, name, data) => {
      saved[name] = data;
      return Promise.resolve({ name });
    },
    queryData: queryBy([
      ['"search"', searches],
      ['"verdict"', [
        item("familysearch", "verdict", { id: "3" }, "familysearch"),
        item("fold3", "verdict", { id: "shared" }, "fold3"),
      ]],
      ['"job"', [
        item(
          "queue",
          "job",
          job("1", {
            site: "familysearch",
            method: "search_records",
            questions: ["which"],
          }),
          "queue",
        ),
      ]],
      [
        '"state"',
        [item("runner", "state", state("1", { result: "s-4" }), "runner")],
      ],
    ]),
  });
  await desk.methods.where_are_we.execute({}, context);
  const summary = desk.resources.summary.schema.parse(saved.summary);
  const { total, searches: listed } = summary.unmarkedSearches;
  assertEquals([total, listed.length, summary.untouchedTruncated], [
    26,
    25,
    true,
  ]);
  assertEquals(listed[0], {
    site: "familysearch",
    name: "s-4",
    hits: 2,
    questions: ["which", "who"],
    at: minutes(4),
  });
  assertEquals(listed.at(-1)?.name, "s-28");
});

function searchDesk() {
  const holds: StoredRecord[] = [];
  let wakes = 0;
  const saved: Record<string, JsonRecord> = {};
  saved.investigation = {
    childThread: "child",
    mainThread: "main",
    stopped: null,
    round: 1,
    maxRounds: 6,
    at: minutes(-40),
    lastWake: null,
    waitingFor: [],
  };
  const jobs: Job[] = [];
  const states: State[] = [];
  const searches: StoredRecord[] = [];
  const messages: string[] = [];
  const queryData = (q: string) => {
    if (q.includes('/question"')) {
      return Promise.resolve([
        item("who", "investigation", saved.investigation, "question"),
      ]);
    }
    if (q.includes('"job"')) {
      return Promise.resolve(jobs.map((j) => item("queue", "job", j, "queue")));
    }
    if (q.includes('"state"')) {
      return Promise.resolve(
        states.map((s) => item("runner", "state", s, "runner")),
      );
    }
    if (q.includes('"search"')) return Promise.resolve(searches);
    if (q.includes('"hold"')) {
      return Promise.resolve(
        holds.filter((d) => d.specName === "hold" && q.includes(d.modelType)),
      );
    }
    if (q.includes('"rest"')) {
      return Promise.resolve(
        holds.filter((d) => d.specName === "rest" && q.includes(d.modelType)),
      );
    }
    return Promise.resolve([]);
  };
  const writeResource = (
    spec: string,
    name: string,
    data: JsonRecord,
  ) => {
    if (spec === "job") jobs.push(Job.parse(data));
    if (spec === "state") states.push(data as State);
    saved[name] = data;
    return Promise.resolve({ name });
  };
  const context = mockContext({
    definition: { name: "who" },
    queryData,
    writeResource,
    repoDir: "/family",
    readResource: (name) => Promise.resolve(saved[name] ?? null),
    readModelData: (name) => {
      if (name === "desk") {
        return Promise.resolve([
          item("desk", "settings", {
            notifier: { kind: "t3code" },
            sites: ["familysearch", "fold3", "newspapers-com", "web-archive"],
          }),
        ]);
      }
      if (name === "familysearch") {
        return Promise.resolve([{
          ...item(name, "search", {
            status: "complete",
            total: 1,
            hits: [{}],
          }, name),
          name: "search-ann",
        }]);
      }
      return Promise.resolve([]);
    },
    runModel: ({ method, arguments: a }) => {
      if (method === "send") messages.push(String(a.prompt));
      if (method === "search_records") {
        return Promise.resolve({
          ok: true,
          resources: [{ name: "search-ann" }],
        });
      }
      return Promise.resolve({ ok: true, resources: [] });
    },
  });
  const errands = () =>
    desk.methods.run_errands.execute(
      {},
      {
        ...context,
        globalArgs: DeskSettings.parse({
          maxInvestigations: 2,
          notifier: { kind: "t3code", runner: "t3-runner" },
        }),
        runModel: async ({ name, method }) => {
          assertEquals([name, method], ["who", "wake"]);
          wakes++;
          await question.methods.wake.execute({}, context);
          return { ok: true, resources: [] };
        },
      },
    );
  return {
    saved,
    jobs,
    states,
    searches,
    holds,
    context,
    messages,
    errands,
    wakes: () => wakes,
  };
}

Deno.test("three queued searches spend one round once waiting, and burn zero rounds before wait", async () => {
  const { saved, jobs, states, searches, messages, errands, wakes } =
    searchDesk();
  const ids = ["one", "two", "three"];
  jobs.push(
    ...ids.map((id) =>
      job(id, { method: "search_records", site: "familysearch" })
    ),
  );
  jobs.push(job("other", { method: "search", questions: ["someone-else"] }));
  // Direct searches during an active round (before question wait) must never wake.
  searches.push({
    ...item("familysearch", "search", {
      question: "who",
      at: minutes(-7),
      status: "complete",
      total: 1,
    }, "familysearch"),
    name: "search-direct",
  });
  await errands();
  assertEquals([wakes(), messages.length, saved.investigation.round], [
    0,
    0,
    1,
  ]);

  // Once the investigator calls wait(), all three queued searches coalesce into one round.
  saved.investigation.waitingFor = ids;
  for (const id of ids) {
    assertEquals([wakes(), messages.length, saved.investigation.round], [
      0,
      0,
      1,
    ]);
    states.push(state(id, { result: "search-" + id }));
    await errands();
  }
  await errands();
  assertEquals([wakes(), messages.length, saved.investigation.round], [
    1,
    1,
    2,
  ]);
  for (const id of ids) {
    assertEquals(messages[0].includes("search-" + id), true);
  }
  assertEquals(saved.investigation.waitingFor, []);
});

Deno.test("a paused search releases finished results but never wakes on its own", async () => {
  const { saved, jobs, states, holds, messages, errands, wakes } = searchDesk();
  jobs.push(
    job("one", { method: "search" }),
    job("two", { method: "search_records", site: "familysearch" }),
  );
  saved.investigation.waitingFor = ["one", "two"];
  holds.push({
    ...item(
      "familysearch",
      "hold",
      { until: minutes(5) },
      "archives/familysearch",
    ),
    name: "hold-search",
  });
  await errands();
  assertEquals(wakes(), 0);
  states.push(state("one"));
  await errands();
  await errands();
  assertEquals([wakes(), messages.length, saved.investigation.waitingFor], [
    1,
    1,
    ["two"],
  ]);
  holds.length = 0;
  states.push(state("two"));
  await errands();
  assertEquals([wakes(), messages.length, saved.investigation.waitingFor], [
    2,
    2,
    [],
  ]);
});

Deno.test("a finished download wakes through a short site hold, but not a runnable search", async () => {
  const { saved, jobs, states, holds, messages, errands, wakes } = searchDesk();
  jobs.push(
    job("scan"),
    job("paper", { method: "search", site: "newspapers-com" }),
  );
  saved.investigation.waitingFor = ["scan", "paper"];
  states.push(state("scan"));
  await errands();
  assertEquals(wakes(), 0);
  holds.push({
    ...item(
      "newspapers-com",
      "hold",
      { until: minutes(5) },
      "archives/newspapers-com",
    ),
    name: "hold-search",
  });
  await errands();
  await errands();
  assertEquals([wakes(), messages.length], [1, 1]);
  assertEquals(messages[0].includes("Still paused"), true);
});

Deno.test("a routine download rest waits for the batch while a real site hold wakes early and appears in desk pauses", async () => {
  const { saved, jobs, states, holds, messages, context, errands } =
    searchDesk();
  jobs.push(
    job("scan-1", { site: "familysearch", method: "download" }),
    job("scan-2", { site: "familysearch", method: "download" }),
  );
  saved.investigation.waitingFor = ["scan-1", "scan-2"];
  states.push(state("scan-1"));
  // A polite 4-minute rest-download is within SOON_MINUTES (20) and is NOT a site hold.
  holds.push({
    ...item(
      "familysearch",
      "rest",
      { until: minutes(4) },
      "archives/familysearch",
    ),
    name: "rest-download",
  });
  await errands();
  assertEquals([
    messages.length,
    saved.investigation.round,
    saved.investigation.waitingFor,
  ], [0, 1, ["scan-1", "scan-2"]]);

  // desk.where_are_we does not surface routine download rests as site pauses.
  await desk.methods.where_are_we.execute({}, {
    ...context,
    globalArgs: DeskSettings.parse({
      sites: ["familysearch"],
      notifier: { kind: "none" },
    }),
  });
  assertEquals(saved.summary.pauses, []);

  // A longer rest beyond SOON_MINUTES still wakes so finished scans aren't stranded.
  holds[0] = {
    ...item(
      "familysearch",
      "rest",
      { until: minutes(30) },
      "archives/familysearch",
    ),
    name: "rest-download",
  };
  await errands();
  assertEquals([
    messages.length,
    saved.investigation.round,
    saved.investigation.waitingFor,
  ], [1, 2, []]);

  // Reset to a short 5-minute real site hold: marks item.held = true, wakes early, and appears in desk pauses.
  saved.investigation.waitingFor = ["scan-1", "scan-2"];
  holds[0] = {
    ...item(
      "familysearch",
      "hold",
      { until: minutes(5) },
      "archives/familysearch",
    ),
    name: "hold-download",
  };
  await errands();
  assertEquals([
    messages.length,
    saved.investigation.round,
    saved.investigation.waitingFor,
  ], [2, 3, []]);
  assertEquals(messages[1].includes("Still paused"), true);

  await desk.methods.where_are_we.execute({}, {
    ...context,
    globalArgs: DeskSettings.parse({
      sites: ["familysearch"],
      notifier: { kind: "none" },
    }),
  });
  const pauses = z.array(z.string()).parse(saved.summary.pauses);
  assertEquals(pauses.length, 1);
  assertEquals(pauses[0].startsWith("familysearch: no download until "), true);
});

Deno.test("active rounds never wake on direct or unawaited searches; waiting rounds coalesce queued searches and keep pending scans", async () => {
  const { saved, jobs, states, searches, messages, context, errands } =
    searchDesk();
  const add = queue.methods.add;
  await add.execute(
    add.arguments.parse({
      by: "a",
      question: "who",
      jobs: [{
        site: "familysearch",
        method: "search_records",
        arguments: { surname: "Jones" },
      }],
    }),
    context,
  );
  // Active investigator has not called wait(): even completed queued or logged searches do not burn a round.
  await runner.methods.work.execute({ minutes: 0 }, {
    ...context,
    definition: { name: "runner-familysearch" },
  });
  searches.push(
    item("web-archive", "search", {
      question: "who",
      at: minutes(-10),
      status: "complete",
      total: 0,
    }, "web-archive"),
  );
  await errands();
  await errands();
  assertEquals([messages.length, saved.investigation.round], [0, 1]);

  // Once waiting on a scan and a queued search, the finished search wakes early and keeps the pending scan.
  jobs.push(
    filed("scan"),
    job("paper", { site: "newspapers-com", method: "search" }),
  );
  saved.investigation.waitingFor = ["scan", "paper"];
  states.push(state("paper"));
  await errands();
  assertEquals(saved.investigation.waitingFor, ["scan"]);
  assertEquals([messages.length, saved.investigation.round], [1, 2]);
  // Additional direct/logged searches while waiting on the scan never trigger another wake.
  searches[0].attributes.at = minutes(-1);
  await errands();
  assertEquals([messages.length, saved.investigation.round], [1, 2]);
});

Deno.test("mark_batch saves hundreds of ordinary verdicts in one site run", async () => {
  const batch = familysearch.methods.mark_batch;
  const marks = Array.from({ length: 300 }, (_, i) => ({
    id: "Hit " + i,
    verdict: i % 2 ? "ours" : "not_ours",
    note: "Checked " + i,
  }));
  const saved = new Map<string, JsonRecord>();
  const context = mockContext({
    writeResource: (spec, name, data) => {
      assertEquals(spec, "verdict");
      const { at, ...mark } = familysearch.resources.verdict.schema.parse(data);
      assertEquals(Boolean(at), true);
      saved.set(name, mark);
      return Promise.resolve({ name });
    },
  });
  const args = batch.arguments.parse({ marks, by: "triage" });
  const result = await batch.execute(args, context);
  assertEquals(result.dataHandles.length, marks.length);
  assertEquals(saved.size, marks.length);
  marks.forEach((mark, i) =>
    assertEquals(saved.get("verdict-hit-" + i), { ...mark, by: "triage" })
  );
  saved.clear();
  await assertRejects(
    () =>
      batch.execute({
        ...args,
        marks: [args.marks[0], { ...args.marks[1], id: "hit-0" }],
      }, context),
    Error,
    "distinct",
  );
  assertEquals(saved.size, 0);
});

Deno.test("open site registry lets queue and runner execute custom third-party archive behaviors", async () => {
  const ran: Array<{ modelType: string; name: string; method: string }> = [];
  const customSite = {
    name: "irish-genealogy",
    modelType: "@example/irish/records",
    methods: ["search", "download"],
    searchable: true,
    laneBy: "none" as const,
    methodLanes: {},
    idPrefixLanes: {},
  };
  const deskSettings = DeskSettings.parse({ sites: [customSite] });
  const stored: StoredRecord[] = [{
    modelType: "@josh/genealogy/desk",
    modelName: "desk",
    specName: "settings",
    name: "settings",
    attributes: deskSettings,
  }];
  const queueCtx = mockContext({
    readModelData: (owner) =>
      Promise.resolve(stored.filter((d) => d.modelName === owner)),
    queryData: () => Promise.resolve([]),
    writeResource: (spec, name, data) => {
      stored.push({
        modelType: "@josh/genealogy/queue",
        modelName: "queue",
        specName: spec,
        name,
        attributes: data,
      });
      return Promise.resolve({ name });
    },
  });
  await queue.methods.add.execute(
    queue.methods.add.arguments.parse({
      jobs: [{
        site: "irish-genealogy",
        method: "search",
        arguments: { surname: "Murphy" },
      }],
      by: "tester",
    }),
    queueCtx,
  );
  // Sites outside desk.sites are refused by queue.add.
  await assertRejects(
    () =>
      queue.methods.add.execute(
        queue.methods.add.arguments.parse({
          jobs: [{
            site: "missouri-heritage",
            method: "search",
            arguments: { name: "Murphy" },
          }],
          by: "tester",
        }),
        queueCtx,
      ),
    Error,
    "missouri-heritage has no search",
  );
  const runnerCtx = mockContextWith({}, {
    definition: { name: "runner-irish-genealogy" },
    readModelData: (owner) =>
      Promise.resolve(stored.filter((d) => d.modelName === owner)),
    queryData: (predicate) =>
      Promise.resolve(
        stored.filter((d) =>
          predicate.includes('specName == "job"') ? d.specName === "job" : false
        ),
      ),
    runModel: (call) => {
      ran.push({
        modelType: call.modelType,
        name: call.name,
        method: call.method,
      });
      return Promise.resolve({ ok: true, resources: [] });
    },
    writeResource: (_spec, name) => Promise.resolve({ name }),
  });
  await runner.methods.work.execute(
    runner.methods.work.arguments.parse({ minutes: 1 }),
    runnerCtx,
  );
  assertEquals(ran, [{
    modelType: "@example/irish/records",
    name: "irish-genealogy",
    method: "search",
  }]);
});

Deno.test("every queued method across all SITE_PRESETS declares a by argument", () => {
  type SiteBehavior = {
    type: string;
    methods: Record<string, { arguments: z.ZodType }>;
  };
  const siteBehaviors = new Map<string, SiteBehavior>([
    ["archive-org", archiveOrg],
    ["blm-land", blmLand],
    ["census-1950", census1950],
    ["familysearch", familysearch],
    ["findagrave", findagrave],
    ["fold3", fold3],
    ["library-of-virginia", libraryOfVirginia],
    ["loc-newspapers", locNewspapers],
    ["missouri-heritage", missouriHeritage],
    ["national-archives", nationalArchives],
    ["newspapers-com", newspapersCom],
    ["web-archive", webArchive],
  ]);
  assertEquals(
    [...siteBehaviors.keys()].sort(),
    Object.keys(SITE_PRESETS).sort(),
  );
  for (const [site, entry] of Object.entries(SITE_PRESETS)) {
    const behavior = siteBehaviors.get(site)!;
    assertEquals(behavior.type, entry.modelType, `modelType mismatch: ${site}`);
    for (const method of entry.methods) {
      const def = behavior.methods[method];
      assertEquals(
        Boolean(def),
        true,
        `missing method ${site}.${method}`,
      );
      // Swamp validates argument keys against the top-level Zod object shape
      // and rejects unknown keys; queue.add always injects `by`.
      const fields = def.arguments instanceof z.ZodObject
        ? def.arguments.shape
        : {};
      assertEquals(
        "by" in fields,
        true,
        `${site}.${method} must declare "by" in its arguments schema`,
      );
    }
  }
});

Deno.test("desk reservations cannot be replayed via question.assign after release", async () => {
  const store = new Map<string, Map<string, StoredRecord>>();
  const put = (
    modelType: string,
    modelName: string,
    specName: string,
    name: string,
    attributes: JsonRecord,
  ) => {
    let bucket = store.get(modelName);
    if (!bucket) {
      bucket = new Map();
      store.set(modelName, bucket);
    }
    bucket.set(name, { modelType, modelName, specName, name, attributes });
  };
  const readModel = (
    modelName: string,
  ) => [...(store.get(modelName)?.values() ?? [])];
  const queryAll = (q: string) => {
    const allRecords = [...store.values()].flatMap((b) => [...b.values()]);
    if (q.includes('/question"')) {
      return allRecords.filter((r) =>
        r.modelType === "@josh/genealogy/question"
      );
    }
    return allRecords;
  };
  const qCtx = (name: string) =>
    mockContext({
      definition: { name },
      readResource: (resName) =>
        Promise.resolve(store.get(name)?.get(resName)?.attributes ?? null),
      writeResource: (spec, resName, data) => {
        put("@josh/genealogy/question", name, spec, resName, data);
        return Promise.resolve({ name: resName });
      },
      readModelData: (owner) => Promise.resolve(readModel(owner)),
      queryData: (q) => Promise.resolve(queryAll(q)),
    });
  const dCtx = deskContext({
    readResource: (resName) =>
      Promise.resolve(store.get("desk")?.get(resName)?.attributes ?? null),
    writeResource: (spec, resName, data) => {
      put("@josh/genealogy/desk", "desk", spec, resName, data);
      return Promise.resolve({ name: resName });
    },
    readModelData: (owner) => Promise.resolve(readModel(owner)),
    queryData: (q) => Promise.resolve(queryAll(q)),
    runModel: async ({ modelType, name, method, arguments: args }) => {
      if (modelType === "@josh/genealogy/question" && method === "assign") {
        await question.methods.assign.execute(
          question.methods.assign.arguments.parse(args),
          qCtx(name),
        );
        return { ok: true, resources: [{ name: "investigation" }] };
      }
      return { ok: true, resources: [] };
    },
  }, { maxInvestigations: 2 });

  // Open two questions about the same person.
  await question.methods.open.execute(
    { asks: "Question A?", about: ["ann-example"] },
    qCtx("q-a"),
  );
  await question.methods.open.execute(
    { asks: "Question B?", about: ["ann-example"] },
    qCtx("q-b"),
  );

  const assignAArgs = {
    mainThread: "main-1",
    childThread: "child-a",
    maxRounds: 6,
  };
  // Assign A through desk.assign_investigation -> consumes reservation A.
  await desk.methods.assign_investigation.execute(
    { question: "q-a", ...assignAArgs },
    dCtx,
  );
  const invAfterAssign = store.get("q-a")?.get("investigation")?.attributes;
  const firstReservationId = z.string().min(1).parse(
    invAfterAssign?.reservationId,
  );

  // Release A -> stopped investigation preserves reservationId.
  await question.methods.take.execute({ by: "child-a", hours: 4 }, qCtx("q-a"));
  await question.methods.release.execute({ by: "child-a" }, qCtx("q-a"));
  const invAfterRelease = store.get("q-a")?.get("investigation")?.attributes;
  assertEquals(invAfterRelease?.reservationId, firstReservationId);
  assertEquals(invAfterRelease?.stopped, "Released");

  // Assign overlapping B via desk.assign_investigation -> succeeds.
  await desk.methods.assign_investigation.execute(
    {
      question: "q-b",
      mainThread: "main-1",
      childThread: "child-b",
      maxRounds: 6,
    },
    dCtx,
  );

  // Replaying A's question.assign directly MUST be rejected even though desk still holds reservation-q-a.
  await assertRejects(
    () => question.methods.assign.execute(assignAArgs, qCtx("q-a")),
    Error,
    "desk.assign_investigation",
  );

  // Once B is released, a fresh desk.assign_investigation for A writes a new reservationId and succeeds.
  await question.methods.release.execute({ by: "child-b" }, qCtx("q-b"));
  await desk.methods.assign_investigation.execute(
    { question: "q-a", ...assignAArgs },
    dCtx,
  );
  const invAfterReassign = store.get("q-a")?.get("investigation")?.attributes;
  assertEquals(invAfterReassign?.stopped, null);
  assertEquals(
    invAfterReassign?.reservationId !== firstReservationId,
    true,
  );
});

Deno.test("failed desk.assign_investigation closes reservation so direct replay cannot bypass admission", async () => {
  const store = new Map<string, Map<string, StoredRecord>>();
  const put = (
    modelType: string,
    modelName: string,
    specName: string,
    name: string,
    attributes: JsonRecord,
  ) => {
    let bucket = store.get(modelName);
    if (!bucket) {
      bucket = new Map();
      store.set(modelName, bucket);
    }
    bucket.set(name, { modelType, modelName, specName, name, attributes });
  };
  const readModel = (
    modelName: string,
  ) => [...(store.get(modelName)?.values() ?? [])];
  const queryAll = (q: string) => {
    const allRecords = [...store.values()].flatMap((b) => [...b.values()]);
    if (q.includes('/question"')) {
      return allRecords.filter((r) =>
        r.modelType === "@josh/genealogy/question"
      );
    }
    return allRecords;
  };
  const qCtx = (name: string) =>
    mockContext({
      definition: { name },
      readResource: (resName) =>
        Promise.resolve(store.get(name)?.get(resName)?.attributes ?? null),
      writeResource: (spec, resName, data) => {
        put("@josh/genealogy/question", name, spec, resName, data);
        return Promise.resolve({ name: resName });
      },
      readModelData: (owner) => Promise.resolve(readModel(owner)),
      queryData: (q) => Promise.resolve(queryAll(q)),
    });
  let failNext = true;
  const dCtx = deskContext({
    readResource: (resName) =>
      Promise.resolve(store.get("desk")?.get(resName)?.attributes ?? null),
    writeResource: (spec, resName, data) => {
      put("@josh/genealogy/desk", "desk", spec, resName, data);
      return Promise.resolve({ name: resName });
    },
    readModelData: (owner) => Promise.resolve(readModel(owner)),
    queryData: (q) => Promise.resolve(queryAll(q)),
    runModel: async ({ modelType, name, method, arguments: args }) => {
      if (failNext) {
        failNext = false;
        return { ok: false, error: { message: "timed out" } };
      }
      if (modelType === "@josh/genealogy/question" && method === "assign") {
        await question.methods.assign.execute(
          question.methods.assign.arguments.parse(args),
          qCtx(name),
        );
        return { ok: true, resources: [{ name: "investigation" }] };
      }
      return { ok: true, resources: [] };
    },
  }, { maxInvestigations: 1 });

  await question.methods.open.execute(
    { asks: "Question A?", about: ["ann-example"] },
    qCtx("q-a"),
  );
  await question.methods.open.execute(
    { asks: "Question B?", about: ["ann-example"] },
    qCtx("q-b"),
  );

  const assignAArgs = {
    mainThread: "main-1",
    childThread: "child-a",
    maxRounds: 6,
  };
  await assertRejects(
    () =>
      desk.methods.assign_investigation.execute(
        { question: "q-a", ...assignAArgs },
        dCtx,
      ),
    Error,
    "timed out",
  );
  // Reservation must be closed immediately after the failed assignment.
  assertEquals(
    store.get("desk")?.get("reservation-active")?.attributes.status,
    "closed",
  );
  // Assign overlapping B -> succeeds.
  await desk.methods.assign_investigation.execute(
    {
      question: "q-b",
      mainThread: "main-1",
      childThread: "child-b",
      maxRounds: 6,
    },
    dCtx,
  );
  // Replaying A directly MUST be rejected so A and B cannot both become active.
  await assertRejects(
    () => question.methods.assign.execute(assignAArgs, qCtx("q-a")),
    Error,
    "desk.assign_investigation",
  );
});

Deno.test("cached census-1950 search records cacheHit so runner saves result and go_cold succeeds", async () => {
  const fields = {
    text: "Ann Example",
    place: "Missouri",
    from: 1950,
    to: 1950,
  };
  const savedSearchName = await searchName(fields);
  const nowIso = new Date().toISOString();
  const censusData = new Map<string, StoredRecord>([[
    savedSearchName,
    {
      modelType: "@josh/genealogy/archives/census-1950",
      modelName: "census-1950",
      specName: "search",
      name: savedSearchName,
      attributes: {
        fields,
        url:
          "https://1950census.archives.gov/api/search?state=MO&name=Ann+Example",
        by: "earlier-agent",
        at: nowIso,
        status: "complete",
        total: 0,
        hits: [],
      },
    },
  ]]);
  const queueJobs: StoredRecord[] = [
    item(
      "queue",
      "job",
      job("census-1", {
        site: "census-1950",
        method: "search",
        arguments: {
          name: "Ann Example",
          state: "MO",
          by: "investigator",
          question: "q-census",
          again: false,
          limit: 500,
        },
        questions: ["q-census"],
        at: minutes(-10),
      }),
      "queue",
    ),
  ];
  const runnerStates: StoredRecord[] = [];
  const deskRecords: StoredRecord[] = [
    item("desk", "settings", { sites: ["census-1950"] }, "desk"),
  ];
  const censusCtx = mockContext({
    definition: { name: "census-1950" },
    readResource: (name) =>
      Promise.resolve(censusData.get(name)?.attributes ?? null),
    writeResource: (spec, name, data) => {
      censusData.set(name, {
        modelType: "@josh/genealogy/archives/census-1950",
        modelName: "census-1950",
        specName: spec,
        name,
        attributes: data,
      });
      return Promise.resolve({ name });
    },
  });
  const runnerCtx = mockContextWith({}, {
    definition: { name: "runner-census-1950" },
    readModelData: (owner) => {
      if (owner === "desk") return Promise.resolve(deskRecords);
      if (owner === "census-1950") {
        return Promise.resolve([...censusData.values()]);
      }
      return Promise.resolve([]);
    },
    queryData: (predicate) => {
      if (predicate.includes('"job"')) return Promise.resolve(queueJobs);
      if (predicate.includes('"state"')) return Promise.resolve(runnerStates);
      return Promise.resolve([]);
    },
    runModel: async ({ method, arguments: args }) => {
      assertEquals(method, "search");
      const res = await census1950.methods.search.execute(
        census1950.methods.search.arguments.parse(args),
        censusCtx,
      );
      // Interleave a concurrent cached search for Bob before runner rereads site data.
      const bobFields = {
        text: "Bob Other",
        place: "Missouri",
        from: 1950,
        to: 1950,
      };
      const bobSearchName = await searchName(bobFields);
      censusData.set(bobSearchName, {
        modelType: "@josh/genealogy/archives/census-1950",
        modelName: "census-1950",
        specName: "search",
        name: bobSearchName,
        attributes: {
          fields: bobFields,
          url:
            "https://1950census.archives.gov/api/search?state=MO&name=Bob+Other",
          by: "earlier-agent",
          at: nowIso,
          status: "complete",
          total: 0,
          hits: [],
        },
      });
      await census1950.methods.search.execute(
        census1950.methods.search.arguments.parse({
          name: "Bob Other",
          state: "MO",
          by: "other-agent",
          again: false,
          limit: 500,
        }),
        censusCtx,
      );
      return { ok: true, resources: res.dataHandles };
    },
    writeResource: (spec, name, data) => {
      if (spec === "state") {
        runnerStates.push({
          modelType: "@josh/genealogy/runner",
          modelName: "runner-census-1950",
          specName: spec,
          name,
          attributes: data,
        });
      }
      return Promise.resolve({ name });
    },
  });

  await runner.methods.work.execute({ minutes: 1 }, runnerCtx);
  assertEquals(runnerStates.length, 1);
  assertEquals(runnerStates[0].attributes.status, "done");
  assertEquals(runnerStates[0].attributes.result, savedSearchName);
  assertEquals(runnerStates[0].attributes.note, "already saved");

  const qState: JsonRecord = {
    asks: "Where was Ann Example in 1950?",
    about: [],
    status: "in_progress",
    note: "",
    claims: [],
    takenBy: "investigator",
    takenUntil: minutes(60),
    at: nowIso,
  };
  const savedQuestions: JsonRecord[] = [];
  const qCtx = mockContext({
    definition: { name: "q-census" },
    readResource: (name) =>
      Promise.resolve(name === "question" ? qState : null),
    writeResource: (spec, name, data) => {
      if (spec === "question") savedQuestions.push(data);
      return Promise.resolve({ name });
    },
    readModelData: (owner) => {
      if (owner === "desk") return Promise.resolve(deskRecords);
      if (owner === "q-census") {
        return Promise.resolve([
          item("q-census", "question", qState, "question"),
        ]);
      }
      return Promise.resolve([]);
    },
    queryData: (predicate) => {
      if (predicate.includes('"search"')) {
        return Promise.resolve(
          [...censusData.values()].filter((d) => d.specName === "search"),
        );
      }
      if (predicate.includes('"job"')) return Promise.resolve(queueJobs);
      if (predicate.includes('"state"')) return Promise.resolve(runnerStates);
      return Promise.resolve([]);
    },
  });

  await question.methods.go_cold.execute(
    question.methods.go_cold.arguments.parse({
      by: "investigator",
      why: "Checked 1950 census, no match found",
      warmedBy: "New state census indexes",
    }),
    qCtx,
  );
  assertEquals(savedQuestions.length, 1);
  assertEquals(savedQuestions[0].status, "cold");
});

Deno.test("archive and search-history resource schemas only declare reachable outputs", () => {
  const fieldsOf = (schema: z.ZodType) =>
    schema instanceof z.ZodObject ? schema.shape : {};
  assertEquals("site" in SavedSearch.shape, false);
  assertEquals("site" in ManualSavedSearch.shape, true);
  assertEquals(searchHistory.resources.search.schema, ManualSavedSearch);
  assertEquals(webArchive.resources.search.schema, ManualSavedSearch);
  assertEquals("cacheHit" in webArchive.resources, false);
  assertEquals("rest" in webArchive.resources, false);

  const httpArchives = [
    census1950,
    libraryOfVirginia,
    missouriHeritage,
    nationalArchives,
  ];
  for (const archive of httpArchives) {
    assertEquals("rest" in archive.resources, false, archive.type);
    const fields = fieldsOf(archive.resources.download.schema);
    assertEquals("path" in fields, false, archive.type);
    assertEquals("answers" in fields, false, archive.type);
    assertEquals("sameAs" in fields, true, archive.type);
  }

  const browserWithRest = [familysearch, newspapersCom];
  for (const archive of browserWithRest) {
    assertEquals("rest" in archive.resources, true, archive.type);
    const fields = fieldsOf(archive.resources.download.schema);
    assertEquals("sameAs" in fields, false, archive.type);
    assertEquals("path" in fields, true, archive.type);
    assertEquals("answers" in fields, true, archive.type);
  }

  for (const archive of [blmLand, fold3]) {
    assertEquals("rest" in archive.resources, false, archive.type);
    const fields = fieldsOf(archive.resources.download.schema);
    assertEquals("sameAs" in fields, false, archive.type);
    assertEquals("path" in fields, true, archive.type);
    assertEquals("answers" in fields, true, archive.type);
  }

  assertEquals("rest" in findagrave.resources, false);
  const fgFields = fieldsOf(findagrave.resources.download.schema);
  assertEquals("sameAs" in fgFields, false);
  assertEquals("answers" in fgFields, false);
  assertEquals("path" in fgFields, true);
});

Deno.test("question.release refuses blockedBy while open or browser to_get items remain unfetched", async () => {
  const bucket = new Map<string, StoredRecord>();
  const ctx = mockContext({
    definition: { name: "q-owens" },
    readResource: (name) =>
      Promise.resolve(bucket.get(name)?.attributes ?? null),
    readModelData: () => Promise.resolve([...bucket.values()]),
    writeResource: (spec, name, data) => {
      bucket.set(name, {
        modelType: "@josh/genealogy/question",
        modelName: "q-owens",
        specName: spec,
        name,
        attributes: data,
      });
      return Promise.resolve({ name });
    },
  });
  await question.methods.open.execute(
    { asks: "Parents of Mary Ann Owens?", about: ["mary-ann-owens"] },
    ctx,
  );
  await question.methods.take.execute({ by: "inv-1", hours: 4 }, ctx);
  await question.methods.add_to_get.execute(
    question.methods.add_to_get.arguments.parse({
      id: "census-1860",
      what: "1860 US Census",
      where: "FamilySearch 1:1:MHDL-54V",
      access: "browser",
    }),
    ctx,
  );

  // Punting to the owner with blockedBy is refused while a free online record sits unfetched.
  await assertRejects(
    () =>
      question.methods.release.execute(
        { by: "inv-1", blockedBy: "Need owner to check 1860 census" },
        ctx,
      ),
    Error,
    "free online records are still unfetched",
  );

  // Plain handoff release (no blockedBy) still works so another investigator can pick it up.
  await question.methods.release.execute({ by: "inv-1" }, ctx);
  assertEquals(bucket.get("question")?.attributes.status, "open");

  // Once reclassified to in_person (e.g. affiliate-restricted), blockedBy is allowed.
  await question.methods.take.execute({ by: "inv-2", hours: 4 }, ctx);
  await question.methods.add_to_get.execute(
    question.methods.add_to_get.arguments.parse({
      id: "census-1860",
      what: "1860 US Census",
      where: "FamilySearch affiliate library",
      access: "in_person",
    }),
    ctx,
  );
  await question.methods.release.execute(
    { by: "inv-2", blockedBy: "Affiliate library visit required" },
    ctx,
  );
  assertEquals(bucket.get("question")?.attributes.status, "blocked");
});
