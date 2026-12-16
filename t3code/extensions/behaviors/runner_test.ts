// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import type { z } from "npm:zod@4";
import {
  T3CodeError,
  T3ToolError,
  T3WaitingForInputError,
} from "./_lib/errors.ts";
import type { JsonValue } from "./_lib/schemas.ts";
import { launched, page, reply, setup, waited } from "./_lib/test_support.ts";
import { behavior } from "./runner.ts";

const { run, review, send, capabilities, list, search } = behavior.methods;
const runArgs = (extra: Partial<z.input<typeof run.arguments>> = {}) =>
  run.arguments.parse({ projectId: "project-1", prompt: "Fix it.", ...extra });
const reviewArgs = (extra: Partial<z.input<typeof review.arguments>> = {}) =>
  review.arguments.parse({
    name: "Check",
    projectId: "project-1",
    prompt: "Review it.",
    ...extra,
  });
const finding = {
  severity: "high",
  area: "auth",
  issue: "Token is logged",
  suggestion: "Remove it",
};

Deno.test("run stores the thread, then its reply", async () => {
  const { ctx, backend, written } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [waited()],
    t3_thread_read: [page()],
  });
  const { dataHandles } = await run.execute(runArgs(), ctx);
  const [first, last] = written();
  assertEquals(first.data.status, "queued");
  assertEquals(last.name, "run-fix-it");
  assertEquals([last.data.status, last.data.reply], ["completed", "Done."]);
  assertEquals(dataHandles.length, 1);
  assertEquals(backend.argsOf("t3_thread_launch"), [{
    projectId: "project-1",
    title: "Fix it.",
    message: "Fix it.",
  }]);
  assertEquals(backend.closed, 1);
  behavior.resources.run.schema.parse(last.data);
});

Deno.test("run without waiting stops after the launch", async () => {
  const { ctx, backend } = setup({ t3_thread_launch: [launched] });
  await run.execute(runArgs({ wait: false }), ctx);
  assertEquals(backend.calls.length, 1);
});

const asking = {
  t3_thread_launch: [launched],
  t3_thread_wait: [waited({ status: "running", timedOut: true })],
  t3_thread_read: [
    page({ pendingRequestCount: 1, pendingQuestionRequestIds: ["q-1"] }),
  ],
};

Deno.test("a question is recorded so a workflow can stop for it", async () => {
  const { ctx, written } = setup(asking);
  await run.execute(runArgs(), ctx);
  const { data } = written().at(-1)!;
  assertEquals(data.status, "waiting_for_answer");
  assertEquals(data.waitingForAnswer, true);
  assertEquals(data.threadId, "thread-1");
  assertEquals(data.link, launched.link);
  assertEquals(data.pendingRequestIds, ["q-1"]);
});

Deno.test("failOnQuestion fails with the link", async () => {
  const { ctx } = setup(asking);
  await assertRejects(
    () => run.execute(runArgs({ failOnQuestion: true }), ctx),
    T3WaitingForInputError,
    launched.link,
  );
});

Deno.test("a question left by a later run does not hide the result", async () => {
  const { ctx, written } = setup({
    ...asking,
    t3_thread_wait: [waited({ status: "running", timedOut: true }), waited()],
    t3_thread_read: [page({ pendingRequestCount: 1 }), page()],
  });
  await run.execute(runArgs(), ctx);
  assertEquals(written().at(-1)!.data.status, "completed");
});

Deno.test("a failed run fails the method after saving its error", async () => {
  const error = { ...reply, type: "error", text: "Out of credit." };
  const { ctx, written } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [waited({ status: "failed" })],
    t3_thread_read: [page({}, [error])],
  });
  await assertRejects(
    () => run.execute(runArgs(), ctx),
    T3CodeError,
    "ended as failed. Out of credit.",
  );
  assertEquals(written().at(-1)!.data.error, "Out of credit.");
});

Deno.test("an expired wait fails but keeps the thread id", async () => {
  const { ctx, written } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [() => waited({ status: "running", timedOut: true })],
    t3_thread_read: [page()],
  });
  await assertRejects(
    () => run.execute(runArgs({ waitTimeoutMs: 5 }), ctx),
    T3CodeError,
    "still running",
  );
  assertEquals(written().at(-1)!.data.timedOut, true);
});

Deno.test("a wait that breaks leaves the launch on record", async () => {
  const { ctx, written, backend } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [() => {
      throw new Error("connection lost");
    }],
  });
  await assertRejects(() => run.execute(runArgs(), ctx), Error, "lost");
  assertEquals(written()[0].data.threadId, "thread-1");
  assertEquals(backend.closed, 1);
});

Deno.test("long replies are read in full", async () => {
  const { ctx, written } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [waited()],
    t3_thread_read: [
      page({}, [{
        ...reply,
        text: "a",
        textTruncated: true,
        nextTextOffset: 1,
      }]),
      page({}, [{
        ...reply,
        text: "b",
        textTruncated: true,
        nextTextOffset: 2,
      }]),
      page({}, [{ ...reply, text: "c" }]),
    ],
  });
  await run.execute(runArgs(), ctx);
  assertEquals(written().at(-1)!.data.reply, "abc");
});

const reviewed = (output: JsonValue | undefined) => ({
  t3_thread_launch: [launched],
  t3_thread_wait: [waited({ output })],
  t3_thread_read: [page()],
});

Deno.test("review stores its verdict and findings", async () => {
  const output = { verdict: "fail", summary: "One leak", findings: [finding] };
  const { ctx, written, backend } = setup(reviewed(output));
  await review.execute(reviewArgs(), ctx);
  const { name, data } = written().at(-1)!;
  assertEquals(name, "review-check");
  assertEquals([data.verdict, data.findings], ["fail", [finding]]);
  behavior.resources.review.schema.parse(data);
  const [{ outputSchema, message }] = backend.argsOf("t3_thread_launch");
  assertEquals(
    Object.keys((outputSchema as { properties: object }).properties),
    ["verdict", "summary", "findings"],
  );
  assertEquals(String(message).includes("Do not change files."), true);
});

Deno.test("failOnReject fails after the review is saved", async () => {
  const output = { verdict: "fail", summary: "No", findings: [] };
  const { ctx, written } = setup(reviewed(output));
  await assertRejects(
    () => review.execute(reviewArgs({ failOnReject: true }), ctx),
    T3CodeError,
    "rejected the work",
  );
  assertEquals(written().at(-1)!.specName, "review");
});

Deno.test("a default review without its fields is an error", async () => {
  const { ctx } = setup(reviewed(undefined));
  await assertRejects(
    () => review.execute(reviewArgs(), ctx),
    T3CodeError,
    "without the requested verdict",
  );
});

Deno.test("a custom schema replaces the review fields", async () => {
  const outputSchema = { type: "object", properties: { score: {} } };
  const args = reviewArgs({ outputSchema });
  const { ctx, written, backend } = setup(reviewed({ score: 3 }));
  await review.execute(args, ctx);
  const { data } = written().at(-1)!;
  assertEquals([data.output, data.verdict], [{ score: 3 }, null]);
  assertEquals(
    backend.argsOf("t3_thread_launch")[0].outputSchema,
    outputSchema,
  );
  await assertRejects(
    () => review.execute({ ...args, failOnReject: true }, ctx),
    T3CodeError,
    "returned no verdict",
  );
});

Deno.test("send follows the run its message started", async () => {
  const { ctx, written, backend } = setup({
    t3_thread_send: [{ ...launched, messageId: "m", delivery: "started" }],
    t3_thread_wait: [waited()],
    t3_thread_read: [page()],
  });
  const args = send.arguments.parse({
    threadId: "thread-1",
    prompt: "Go on.",
    mode: "queue",
  });
  await send.execute(args, ctx);
  assertEquals(written().at(-1)!.name, "run-thread-1");
  assertEquals(backend.argsOf("t3_thread_send"), [{
    threadId: "thread-1",
    message: "Go on.",
    mode: "queue",
  }]);
});

Deno.test("a linked environment is addressed on every call", async () => {
  const { ctx, backend } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [waited()],
    t3_thread_read: [page()],
  }, { globals: { environmentId: "env-2" } });
  await run.execute(runArgs(), ctx);
  assertEquals(
    backend.calls.map(({ args }) => args.environmentId),
    ["env-2", "env-2", "env-2"],
  );
});

Deno.test("capabilities, list, and search store what they find", async () => {
  const thread = {
    threadId: "thread-1",
    projectId: "project-1",
    title: "T",
    status: "idle",
    latestRunId: null,
    providerInstanceId: "codex",
    model: "m",
    settled: false,
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  const match = {
    threadId: "thread-1",
    projectId: "project-1",
    title: "T",
    source: "title",
  };
  const { ctx, written } = setup({
    orchestrator_capabilities: [{
      runtimeMode: "auto",
      interactionMode: "default",
      providers: [{ providerInstanceId: "codex" }],
      features: { threadManagement: true },
    }],
    t3_thread_list: [{ threads: [thread], nextCursor: 1, total: 2 }],
    t3_thread_search: [{ matches: [match] }],
  });
  await capabilities.execute({}, ctx);
  await list.execute({ allProjects: true, limit: 1 }, ctx);
  await search.execute(search.arguments.parse({ query: "bug" }), ctx);
  const [found, threads, matches] = written().map(({ data }) => data);
  behavior.resources.capabilities.schema.parse(found);
  behavior.resources.threads.schema.parse(threads);
  behavior.resources.matches.schema.parse(matches);
  assertEquals([threads.truncated, matches.truncated], [true, false]);
});

Deno.test("a tool failure stores nothing", async () => {
  const { ctx, written } = setup({
    t3_thread_launch: [() => {
      throw new T3ToolError("t3_thread_launch", "model_unavailable", "No.");
    }],
  });
  await assertRejects(() => run.execute(runArgs(), ctx), T3ToolError);
  assertEquals(written(), []);
});

Deno.test("structured output waits with untilOutput and skips cancelled drafts", async () => {
  const { ctx, backend, written } = setup({
    t3_thread_launch: [launched],
    t3_thread_wait: [waited({ output: { ok: true } })],
    t3_thread_read: [
      {
        thread: {
          threadId: "thread-1",
          projectId: "project-1",
          title: "Check",
          status: "completed",
          latestRunId: "run-1",
          pendingRequestCount: 0,
          itemCount: 3,
        },
        items: [{
          type: "assistant_message",
          status: "cancelled",
          position: 2,
          itemId: "draft-1",
          runId: "run-1",
          text: "",
          textTruncated: false,
        }],
        hasMore: true,
        earlierPosition: 2,
      },
      {
        thread: {
          threadId: "thread-1",
          projectId: "project-1",
          title: "Check",
          status: "completed",
          latestRunId: "run-1",
          pendingRequestCount: 0,
          itemCount: 3,
        },
        items: [{
          type: "assistant_message",
          status: "completed",
          position: 1,
          itemId: "final-1",
          runId: "run-1",
          text: "Real reply.",
          textTruncated: false,
        }],
        hasMore: false,
        earlierPosition: null,
      },
    ],
  });
  await run.execute(
    runArgs({ outputSchema: { type: "object", properties: {} } }),
    ctx,
  );
  assertEquals(backend.argsOf("t3_thread_wait")[0].untilOutput, true);
  assertEquals(written().at(-1)!.data.reply, "Real reply.");
});
