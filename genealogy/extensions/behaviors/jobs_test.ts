import { assertEquals } from "jsr:@std/assert@1.0.15";
import type { JsonRecord } from "../../_shared/runtime.ts";
import {
  combine,
  Job,
  nextUp,
  type Ran,
  RunSummary,
  sameWork,
  settle,
  type State,
  summarizeBatch,
} from "../../_shared/jobs.ts";

const T = new Date("2020-01-01T12:00:00Z");
const job = (id: string, over: Partial<Job> = {}): Job =>
  Job.parse({
    id,
    site: "s",
    method: "search",
    arguments: {},
    urgent: false,
    by: "test",
    at: "2020-01-01T00:00:00Z",
    ...over,
  });
const saved = (specName: string, attributes: JsonRecord) => ({
  name: `${specName}-x`,
  specName,
  modelName: "s",
  modelType: "s",
  attributes,
});
const failed: Ran = {
  ok: true,
  saved: [saved("search", { status: "failed", reason: "r" })],
};
const FAR = "2999-01-01T00:00:00Z";

Deno.test("a failed job waits longer each time, then gives up", () => {
  let state: State | null = null;
  const waits: (number | null)[] = [];
  for (let i = 0; i < 5; i++) {
    state = settle(job("a"), state, failed, T);
    waits.push(
      state.notBefore
        ? (Date.parse(state.notBefore) - T.getTime()) / 60_000
        : null,
    );
  }
  assertEquals(waits, [2, 4, 8, 16, null]);
  assertEquals([state!.status, state!.tries], ["gave_up", 5]);
});

Deno.test("a site's limit pauses the job without using up a try", () => {
  const limited: Ran = {
    ok: true,
    saved: [
      saved("download", { status: "refused", reason: "limit" }),
      saved("hold", { until: FAR, reason: "limit" }),
    ],
  };
  const state = settle(job("a"), null, limited, T);
  assertEquals([state.status, state.tries, state.notBefore], [
    "waiting",
    0,
    FAR,
  ]);
});

Deno.test("our own gap between downloads isn't a refusal", () => {
  const spaced: Ran = {
    ok: true,
    saved: [
      saved("rest", { until: FAR }),
      saved("download", { status: "saved" }),
    ],
  };
  assertEquals(settle(job("a"), null, spaced, T).status, "done");
});

Deno.test("a pause we only guessed at still costs a try, so a bad page ends", () => {
  const guessed: Ran = {
    ok: true,
    saved: [
      saved("download", { status: "refused", reason: "nothing" }),
      saved("hold", { until: FAR, reason: "nothing", told: false }),
    ],
  };
  let state = settle(job("a"), null, guessed, T);
  assertEquals([state.tries, state.notBefore], [1, FAR]);
  for (let i = 0; i < 4; i++) state = settle(job("a"), state, guessed, T);
  assertEquals([state.status, state.notBefore], ["gave_up", null]);
});

Deno.test("a permanently locked film gives up on the first try without burning retries", () => {
  const reason =
    "This page can't be downloaded here: Due to contract restrictions this feature is disabled";
  const locked: Ran = {
    ok: true,
    saved: [saved("download", { status: "refused", reason })],
  };
  const state = settle(job("a"), null, locked, T);
  assertEquals([state.status, state.tries, state.notBefore, state.note], [
    "gave_up",
    1,
    null,
    reason,
  ]);
});

Deno.test("a closed browser doesn't use up a job's tries", () => {
  const reason = "Error: The paired browser isn't connected right now";
  const runs: Ran[] = [
    { ok: false, error: reason },
    { ok: true, saved: [saved("search", { status: "failed", reason })] },
  ];
  for (const ran of runs) {
    const state = settle(job("a"), null, ran, T);
    assertEquals([state.status, state.tries, state.notBefore], [
      "waiting",
      0,
      "2020-01-01T12:10:00.000Z",
    ]);
  }
});

Deno.test("the same search for two questions is one job", () => {
  const args = { text: "Smith", by: "a", question: "q1", limit: 50 };
  assertEquals(
    sameWork("search", args),
    sameWork("search", { limit: 90, question: "q2", by: "b", text: "Smith" }),
  );
  assertEquals(
    sameWork("search", args) === sameWork("search", { ...args, text: "Smyth" }),
    false,
  );
  const known = job("a", { arguments: args, questions: ["q1"] });
  const asked = job("a", {
    arguments: { ...args, limit: 90 },
    questions: ["q2"],
    urgent: true,
    at: "2020-01-02T00:00:00Z",
  });
  const bumped = combine(asked, known, true);
  assertEquals(bumped.questions, ["q1", "q2"]);
  assertEquals([bumped.arguments.limit, bumped.urgent], [90, true]);
  // Its place, its tries and its wait are kept.
  assertEquals(bumped.at, known.at);
  assertEquals(combine(asked, known, false).at, asked.at);
  assertEquals(combine(known, bumped, true).urgent, true);
});

Deno.test("finished, capped and already-saved jobs are done", () => {
  const done = (r: Ran) => settle(job("a"), null, r, T).status;
  const search = (status: string) =>
    saved("search", { status, hits: [], total: 9 });
  assertEquals(done({ ok: true, saved: [search("complete")] }), "done");
  assertEquals(done({ ok: true, saved: [search("partial")] }), "done");
  assertEquals(done({ ok: true, saved: [] }), "done");
  assertEquals(done({ ok: false, error: "browser is gone" }), "waiting");
});

Deno.test("urgent jobs go first, and paused downloads don't hold up searches", () => {
  const jobs = [
    job("old", { method: "download" }),
    job("first", { at: "2020-01-01T01:00:00Z" }),
    job("rush", { at: "2020-01-01T02:00:00Z", urgent: true }),
  ];
  const next = (list: Job[], states: State[] = [], holds = {}) =>
    nextUp(list, new Map(states.map((s) => [s.job, s])), holds, T)?.id;
  assertEquals(next(jobs), "rush");
  assertEquals(next(jobs.slice(0, 2)), "old");
  assertEquals(next(jobs.slice(0, 2), [], { download: FAR }), "first");
  const done = settle(job("first"), null, { ok: true, saved: [] }, T);
  assertEquals(next([jobs[1]], [done]), undefined);
  const retry = settle(job("first"), null, failed, T);
  assertEquals(next([jobs[1]], [retry]), undefined);
  // A page that failed waits behind one that hasn't been tried, even if urgent.
  const tried = { ...settle(job("rush"), null, failed, T), notBefore: null };
  assertEquals(next(jobs, [tried]), "old");
  // Added again after it finished: it runs again.
  assertEquals(
    next([job("first", { at: "2020-01-01T12:00:01Z" })], [done]),
    "first",
  );
});

Deno.test("settle records the cached search resource name on a cacheHit without spending a try", () => {
  const state = settle(
    job("cached-1"),
    null,
    {
      ok: true,
      saved: [
        saved("cacheHit", {
          search: "search-ann-example-missouri-abc123",
          at: T.toISOString(),
        }),
      ],
    },
    T,
  );
  assertEquals(state, {
    job: "cached-1",
    status: "done",
    tries: 0,
    notBefore: null,
    note: "already saved",
    result: "search-ann-example-missouri-abc123",
    at: T.toISOString(),
  });
});

Deno.test("summarizeBatch sets errorsTruncated only when distinct errors exceed the cap", () => {
  const ten = Array.from({ length: 10 }, (_, i) => `err-${i}`);
  const exact = RunSummary.parse(summarizeBatch({
    attempted: 10,
    succeeded: 0,
    deferred: 0,
    failed: 10,
    errors: [...ten, "err-0"],
    at: T.toISOString(),
  }));
  assertEquals(exact.errors.length, 10);
  assertEquals(exact.errorsTruncated, false);

  const eleven = [...ten, "err-10"];
  const truncated = RunSummary.parse(summarizeBatch({
    attempted: 11,
    succeeded: 0,
    deferred: 0,
    failed: 11,
    errors: eleven,
    at: T.toISOString(),
  }));
  assertEquals(truncated.errors.length, 10);
  assertEquals(truncated.errorsTruncated, true);
});
