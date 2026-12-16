// SPDX-License-Identifier: MIT
import { createReportTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import type { JsonRecord } from "../behaviors/_lib/schemas.ts";
import { type MethodReportContext, report } from "./t3code_summary.ts";

type TestRecord = JsonRecord | string;

interface Options {
  type?: string;
  method?: string;
  error?: string;
  contentType?: string;
}

const LINK = "https://app.t3.codes/threads/env/thread-1";

/** Run the report over stored records; a string is stored as it is. */
function summarizeRecords(
  records: Record<string, TestRecord>,
  { type = "runner", method = "run", error, contentType = "application/json" }:
    Options = {},
) {
  const modelType = `@josh/t3code/${type}`;
  const stored = Object.entries(records).map(([name, value]) => {
    const raw = z.string().safeParse(value);
    const content = new TextEncoder().encode(
      raw.success ? raw.data : JSON.stringify(value),
    );
    const data = {
      name,
      kind: "resource" as const,
      dataId: name,
      version: 1,
      size: content.length,
    };
    return { data, content };
  });
  const { context } = createReportTestContext({
    scope: "method",
    modelType,
    modelId: "agents-id",
    definition: { id: "agents-id", name: "agents", version: 1, tags: {} },
    methodName: method,
    executionStatus: error ? "failed" : "succeeded",
    errorMessage: error,
    dataHandles: stored.map(({ data }) => ({
      ...data,
      specName: data.name,
      tags: {},
      metadata: {
        contentType,
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: {},
        ownerDefinition: { ownerType: "model-method", ownerRef: method },
      },
    })),
    dataArtifacts: stored.map(({ data, content }) => ({
      modelType,
      modelId: "agents-id",
      data: { ...data, contentType },
      content,
    })),
  });
  if (context.scope !== "method") {
    throw new Error("Expected a method report test context.");
  }
  return report.execute(context);
}

const run = (extra: JsonRecord = {}) => ({
  name: "slow-tests",
  threadId: "thread-1",
  runId: "run-1",
  link: LINK,
  status: "completed",
  waitingForAnswer: false,
  timedOut: false,
  pendingRequestIds: [],
  reply: "PRIVATE REPLY",
  error: null,
  output: { secret: "PRIVATE OUTPUT" },
  ...extra,
});

Deno.test("a finished run links to its thread", async () => {
  const { markdown, json } = await summarizeRecords({
    "run-slow-tests": run(),
  });
  assertStringIncludes(markdown, "# T3 Code: agents run");
  assertStringIncludes(markdown, "**SUCCEEDED** — @josh/t3code/runner");
  assertStringIncludes(
    markdown,
    `- slow-tests: [thread-1](<${LINK}>) — completed`,
  );
  assertEquals(markdown.includes("WAITING"), false);
  assertEquals(json, {
    behavior: "agents",
    behaviorType: "@josh/t3code/runner",
    method: "run",
    executionStatus: "succeeded",
    error: null,
    waitingForAnswer: false,
    threads: [{
      name: "slow-tests",
      threadId: "thread-1",
      runId: "run-1",
      link: LINK,
      status: "completed",
      waitingForAnswer: false,
      timedOut: false,
      error: null,
    }],
    records: [{
      name: "run-slow-tests",
      version: 1,
      fileType: null,
      readable: true,
    }],
  });
});

Deno.test("a question is called out before everything else", async () => {
  const { markdown, json } = await summarizeRecords({
    "run-slow-tests": run({
      status: "waiting_for_answer",
      waitingForAnswer: true,
    }),
  });
  assertStringIncludes(
    markdown,
    `> **WAITING FOR ANSWER**: [thread-1](<${LINK}>) needs a reply`,
  );
  assertEquals(
    markdown.indexOf("WAITING FOR") < markdown.indexOf("## Threads"),
    true,
  );
  assertEquals(json.waitingForAnswer, true);
});

Deno.test("links are read from both forms T3 Code sends", async () => {
  const cases: [unknown, string | null][] = [
    [LINK, LINK],
    ["<t3-thread://v2/env/t1>", "t3-thread://v2/env/t1"],
    ["[Slow tests](t3-thread://v2/env/t1)", "t3-thread://v2/env/t1"],
    ["javascript:alert(1)", null],
    [null, null],
  ];
  for (const [link, expected] of cases) {
    const { json } = await summarizeRecords({ run: run({ link }) });
    assertEquals(json.threads![0].link, expected);
  }
});

const review = (extra: JsonRecord = {}) =>
  run({
    name: "billing",
    verdict: "pass",
    summary: "Looks right.",
    findings: [],
    ...extra,
  });

Deno.test("a passing review shows its verdict and one thread", async () => {
  const { markdown, json } = await summarizeRecords({
    "run-billing": run({ name: "billing" }),
    "review-billing": review(),
  }, { method: "review" });
  assertStringIncludes(markdown, "## Review: PASS — billing");
  assertStringIncludes(markdown, "Looks right.");
  assertStringIncludes(markdown, "No findings.");
  assertEquals(json.threads!.length, 1);
});

Deno.test("a rejected review lists its findings in a table", async () => {
  const finding = {
    severity: "high",
    area: "auth | login",
    issue: "Checks `a || b`\nin the wrong order",
    suggestion: "Swap <them>",
  };
  const { markdown, json } = await summarizeRecords({
    "review-billing": review({ verdict: "fail", findings: [finding] }),
  }, { method: "review", error: "The review rejected the work." });
  assertStringIncludes(markdown, "## Review: FAIL");
  assertStringIncludes(markdown, "| Severity | Area | Issue | Suggestion |");
  assertStringIncludes(
    markdown,
    "| high | auth \\| login | Checks \\`a \\|\\| b\\` in the wrong order | Swap &lt;them> |",
  );
  assertStringIncludes(markdown, "**FAILED**");
  const [stored] = json.reviews!;
  assertEquals([stored.verdict, stored.findings], ["fail", [finding]]);
});

Deno.test("a review without a verdict says so", async () => {
  const { markdown } = await summarizeRecords({
    "review-billing": review({ verdict: null, summary: null }),
  });
  assertStringIncludes(markdown, "## Review: NO VERDICT");
});

const workflowRun = (extra: JsonRecord = {}) => ({
  runId: "wf-1",
  workflow: "triage",
  status: "waiting",
  detail: null,
  result: "PRIVATE RESULT",
  ...extra,
});

Deno.test("a workflow run counts its steps and open questions", async () => {
  const { markdown, json } = await summarizeRecords({
    "run-wf-1": workflowRun({
      steps: [
        { name: "fetch", kind: "step", status: "completed" },
        { name: "approve", kind: "ask", status: "running" },
        { name: "asked", kind: "ask", status: "completed" },
      ],
    }),
  }, { type: "workflow", method: "read" });
  assertStringIncludes(
    markdown,
    "| triage | wf-1 | waiting | 2 completed, 1 running | — |",
  );
  assertStringIncludes(markdown, "Pending questions: 1");
  assertEquals(json.workflows?.pendingQuestions, 1);
});

Deno.test("workflow listings do not guess at questions", async () => {
  const runs = await summarizeRecords({
    runs: { runs: [workflowRun(), workflowRun({ runId: "wf-2" })] },
  }, { type: "workflow", method: "list" });
  assertStringIncludes(runs.markdown, "wf-2");
  assertEquals(runs.json.workflows?.pendingQuestions, null);

  const questions = await summarizeRecords({
    questions: { questions: [{ runId: "wf-1", request: "PRIVATE" }] },
  }, { type: "workflow", method: "questions" });
  assertStringIncludes(questions.markdown, "Pending questions: 1");
  assertEquals(questions.markdown.includes("PRIVATE"), false);
});

const bucket = (
  model: string,
  costUsd: number,
  unpricedRecords = 0,
) => ({
  model,
  costUsd,
  unpricedRecords,
  totals: {
    uncachedInputTokens: 1_000,
    cachedInputTokens: 200,
    cacheCreationTokens: 30,
    outputTokens: 4,
    reasoningTokens: 3,
  },
});

Deno.test("usage is totalled and ranked by cost", async () => {
  const { markdown, json } = await summarizeRecords({
    usage: {
      sinceDay: "2026-12-01",
      untilDay: "2026-12-15",
      buckets: [bucket("small", 1), bucket("big", 2.5), bucket("small", 1, 2)],
      sources: [{
        refreshing: true,
        fingerprint: { resolvedHomePath: "/home/PRIVATE" },
      }],
    },
  }, { type: "ops", method: "usageSummary" });
  assertStringIncludes(
    markdown,
    "2026-12-01 to 2026-12-15: $4.50, 3,702 tokens",
  );
  assertStringIncludes(markdown, "| big | $2.50 |\n| small | $2.00 |");
  assertStringIncludes(markdown, "2 records have no price");
  assertStringIncludes(markdown, "scan was still running");
  assertEquals(markdown.includes("PRIVATE"), false);
  assertEquals(json.usage?.costUsd, 4.5);
});

Deno.test("host resources are shown in readable units", async () => {
  const gib = 2 ** 30;
  const resources = {
    cpuUtilization: 0.256,
    cpuCount: 8,
    availableMemoryBytes: 4 * gib,
    totalMemoryBytes: 16 * gib,
    diskFreeBytes: 100 * gib,
    diskTotalBytes: 500 * gib,
  };
  const options = { type: "ops", method: "hostResources" };
  const { markdown } = await summarizeRecords(
    { hostResources: resources },
    options,
  );
  assertStringIncludes(markdown, "- CPU: 26% of 8 cores");
  assertStringIncludes(markdown, "- Memory: 4.0 GiB free of 16.0 GiB");
  assertStringIncludes(markdown, "- Disk: 100.0 GiB free of 500.0 GiB");

  const unknown = await summarizeRecords({
    hostResources: { ...resources, cpuUtilization: null, diskFreeBytes: null },
  }, options);
  assertStringIncludes(unknown.markdown, "- CPU: unknown of 8 cores");
  assertStringIncludes(unknown.markdown, "- Disk: unknown");
});

Deno.test("a failure keeps its message but not its credentials", async () => {
  const { markdown, json } = await summarizeRecords({}, {
    error:
      "POST https://me:pw@t3.example.com/api/hooks/h/path-secret?k=v failed: Bearer abcdefghijklmnop1234",
  });
  assertStringIncludes(markdown, "**FAILED**");
  assertStringIncludes(markdown, "The method stored nothing.");
  assertEquals(
    json.error,
    "POST https://t3.example.com/api/hooks/h/[redacted] failed: Bearer [redacted]",
  );
  assertEquals(json.executionStatus, "failed");
});

Deno.test("stored secrets and replies stay out of the report", async () => {
  const result = await summarizeRecords({
    "guest-share": {
      threadId: "thread-1",
      url: "https://x.example.com/guest/PRIVATE",
    },
    "hook-w-h": { workflow: "w", name: "h", path: "/PRIVATE" },
    "run-slow-tests": run(),
  });
  assertEquals(JSON.stringify(result).includes("PRIVATE"), false);
});

Deno.test("records that are not JSON objects are listed, not read", async () => {
  for (const content of ["", "not json", "[1]", "null", '"text"']) {
    const { markdown, json } = await summarizeRecords({ odd: content });
    assertStringIncludes(markdown, "- odd v1 (not readable as JSON)");
    assertEquals(json.records, [
      { name: "odd", version: 1, fileType: null, readable: false },
    ]);
  }
});

Deno.test("files such as diffs are listed without their text", async () => {
  const contentType = "text/plain; charset=utf-8";
  const { markdown, json } = await summarizeRecords(
    { "thread-diff-patch-t": '{"threadId": "PRIVATE"}' },
    { type: "ops", method: "threadDiff", contentType },
  );
  assertStringIncludes(markdown, "- thread-diff-patch-t v1 (file)");
  assertEquals(markdown.includes("PRIVATE"), false);
  assertEquals(json.records, [{
    name: "thread-diff-patch-t",
    version: 1,
    fileType: contentType,
    readable: false,
  }]);
});

Deno.test("missing content and malformed fields do not fail the report", async () => {
  const context = (
    getContent: () => Promise<Uint8Array | null>,
  ): MethodReportContext => ({
    modelType: { toString: () => "@josh/t3code/thread" },
    modelId: "id",
    definition: { name: "t" },
    methodName: "read",
    executionStatus: "succeeded",
    dataHandles: [{ name: "gone", version: 2 }],
    dataRepository: { getContent },
  });
  for (
    const getContent of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error("unreadable")),
    ]
  ) {
    const { markdown } = await report.execute(context(getContent));
    assertStringIncludes(markdown, "@josh/t3code/thread");
    assertStringIncludes(markdown, "- gone v2 (not readable as JSON)");
  }
  const { json } = await summarizeRecords({
    run: run({ status: 5, link: {}, error: [] }),
    review: { verdict: "fail", findings: [null, "x", { issue: 1 }] },
    usage: { buckets: [null, { costUsd: "1", totals: null }], sources: 1 },
    workflow: { workflow: "w", status: "running", steps: [null, {}] },
  });
  assertEquals(json.usage?.costUsd, 0);
});
