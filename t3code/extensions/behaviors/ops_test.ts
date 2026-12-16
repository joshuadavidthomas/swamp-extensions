// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError, T3TransportError } from "./_lib/errors.ts";
import type { JsonRecord } from "./_lib/schemas.ts";
import { type ServerReplies, setupServer } from "./_lib/test_support.ts";
import { behavior } from "./ops.ts";

const { methods, resources } = behavior;

const totals = {
  uncachedInputTokens: 1,
  cachedInputTokens: 2,
  cacheCreationTokens: 3,
  outputTokens: 4,
  reasoningTokens: 1,
};
const pricing = {
  status: "fresh",
  source: "models.dev",
  fetchedAt: "2026-12-15T00:00:00.000Z",
  knownModels: 10,
};
const usage = {
  contractVersion: 6,
  readAt: "2026-12-15T00:00:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-12-01",
  untilDay: "2026-12-15",
  buckets: [{
    day: "2026-12-01",
    provider: "claude",
    model: "claude-opus-5-5",
    totals,
    costUsd: 1.5,
    cacheSavingsUsd: 0.5,
    costSource: "modelPriced",
    records: 2,
    unpricedRecords: 0,
    sessions: 1,
  }],
  sources: [{
    fingerprint: {
      hostId: "mac",
      provider: "claude",
      resolvedHomePath: "/home/me/.claude",
      volumeId: "1:2",
    },
    status: "ok",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: 1,
    message: null,
    refreshing: true,
  }],
  pricing,
  scanDurationMs: 5,
};
const diff = {
  threadId: "thread-1",
  fromTurnCount: 0,
  toTurnCount: 2,
  diff: "diff --git a/a b/a",
};
const definitions = {
  directory: "/srv/workflows",
  single: false,
  files: [
    { name: "a.ts", source: "a", workflows: ["a@1"], problems: [] },
    { name: "b.ts", source: "b", workflows: [], problems: [] },
  ],
  problems: [],
  revision: 3,
  problem: null,
};

/** Run a method with parsed arguments and check its record against the schema. */
async function run(
  name: keyof typeof methods,
  args: JsonRecord,
  replies: ServerReplies,
  withoutVaultFor?: string,
) {
  const harness = setupServer(replies, withoutVaultFor);
  // deno-lint-ignore no-explicit-any
  const method = methods[name] as any;
  const result = await method.execute(
    method.arguments.parse(args),
    harness.ctx,
  ).then(() => undefined, (error: Error) => error);
  const written = harness.written();
  for (const { specName, data } of written) {
    resources[specName as keyof typeof resources].schema.parse(data);
  }
  return { ...harness, written, error: result as Error | undefined };
}

Deno.test("simple reads call one RPC and store its fields", async (t) => {
  const host = {
    sampledAt: 1,
    cpuUtilization: null,
    cpuCount: 8,
    availableMemoryBytes: 1,
    totalMemoryBytes: 2,
    disks: [{ mount: "/", freeBytes: 1, totalBytes: 2 }],
  };
  const cleanup = {
    trigger: "manual",
    startedAt: "a",
    finishedAt: "b",
    entries: [{
      kind: "worktree",
      outcome: "kept",
      reason: "uncommitted changes",
      path: "/w",
      projectPath: null,
      threadId: null,
      threadTitle: null,
      bytes: null,
      files: null,
    }],
    counts: { removed: 0, kept: 1, failed: 0 },
    omittedCount: 0,
    bytesFreed: 0,
  };
  const cases: [keyof typeof methods, string, JsonRecord, string][] = [
    ["refreshUsageRates", "server.refreshUsageRates", pricing, "usageRates"],
    ["hostResources", "server.getHostResources", host, "hostResources"],
    ["storageCleanup", "server.runStorageCleanup", cleanup, "storageCleanup"],
  ];
  for (const [method, tag, reply, record] of cases) {
    await t.step(method, async () => {
      const { calls, written, error } = await run(method, {}, { [tag]: reply });
      assertEquals(error, undefined);
      assertEquals(calls, [{ kind: "call", target: tag, payload: {} }]);
      const [{ name, data }] = written;
      assertEquals(name, record);
      const { updatedAt: _, ...stored } = data;
      assertEquals(stored, reply);
    });
  }
});

Deno.test("usage is requested in UTC unless told otherwise", async () => {
  const tag = "server.getUsageSummary";
  const days = { sinceDay: "2026-12-01", untilDay: "2026-12-15" };
  const { calls, written } = await run("usageSummary", days, { [tag]: usage });
  assertEquals(calls[0].payload, { ...days, timeZone: "UTC" });
  const data = written[0].data as typeof usage;
  assertEquals(data.buckets, usage.buckets);
  assertEquals(data.sources[0].refreshing, true);
  const bad = { ...days, sinceDay: "yesterday" };
  assertEquals(methods.usageSummary.arguments.safeParse(bad).success, false);
});

Deno.test("database size comes from the first value of a stream", async () => {
  const tag = "server.getDatabaseStorage";
  const status = {
    databaseBytes: 10,
    reclaimableBytes: 1,
    incrementalVacuumEnabled: true,
    compactCommand: "t3 doctor",
  };
  const measured = await run("databaseStorage", {}, { [tag]: status });
  assertEquals(measured.calls[0].kind, "first");
  assertEquals(measured.written[0].data.databaseBytes, 10);
  const unmeasured = await run("databaseStorage", {}, { [tag]: null });
  assertEquals(unmeasured.written[0].data.available, false);
});

Deno.test("optional trace values are unwrapped", async () => {
  const none = { _tag: "None" };
  const trace = {
    traceFilePath: "/t",
    scannedFilePaths: ["/t"],
    readAt: "now",
    recordCount: 0,
    parseErrorCount: 0,
    firstSpanAt: { _tag: "Some", value: "2026-12-15T00:00:00.000Z" },
    lastSpanAt: none,
    failureCount: 0,
    interruptionCount: 0,
    slowSpanThresholdMs: 1000,
    slowSpanCount: 0,
    logLevelCounts: { Warn: 1 },
    topSpansByCount: [],
    slowestSpans: [],
    commonFailures: [],
    latestFailures: [],
    latestWarningAndErrorLogs: [],
    partialFailure: none,
    error: {
      _tag: "Some",
      value: { kind: "trace-file-not-found", message: "Missing." },
    },
  };
  const { written } = await run("traceDiagnostics", {}, {
    "server.getTraceDiagnostics": trace,
  });
  const data = written[0].data;
  assertEquals(
    [data.firstSpanAt, data.lastSpanAt, data.partialFailure, data.error],
    ["2026-12-15T00:00:00.000Z", null, false, trace.error.value],
  );
});

Deno.test("diffs are stored per thread and kind", async () => {
  const turn = { threadId: "thread-1", fromTurnCount: 1, toTurnCount: 2 };
  const one = await run("turnDiff", turn, {
    "orchestration.getTurnDiff": { ...diff, fromTurnCount: 1 },
  });
  assertEquals(one.calls[0].payload, turn);
  assertEquals(one.written[0].name, "turn-diff-thread-1");
  assertEquals(one.files(), { "turn-diff-patch-thread-1": diff.diff });

  const whole = { threadId: "thread-1", toTurnCount: 2 };
  const all = await run("threadDiff", whole, {
    "orchestration.getFullThreadDiff": diff,
  });
  assertEquals(all.calls[0].payload, whole);
  const [{ name, data }] = all.written;
  assertEquals(name, "thread-diff-thread-1");
  const { updatedAt: _, ...stored } = data;
  assertEquals(stored, {
    threadId: "thread-1",
    fromTurnCount: 0,
    toTurnCount: 2,
    fileName: "thread-diff-patch-thread-1",
    fileVersion: 1,
    bytes: diff.diff.length,
    truncated: false,
  });
});

Deno.test("each repository's diff is a file, and cut-off ones say so", async () => {
  const repos = [
    { name: "root", repositoryPath: "/w", relativePath: "." },
    {
      name: "api-slash",
      repositoryPath: "/w/api/web",
      relativePath: "api/web",
    },
    { name: "api-dash", repositoryPath: "/w/api-web", relativePath: "api-web" },
  ];
  const { written, files } = await run("threadDiff", {
    threadId: "thread-1",
    toTurnCount: 2,
  }, {
    "orchestration.getFullThreadDiff": {
      ...diff,
      diff: "é\n\n[truncated]",
      repositories: [
        { ...repos[0], diff: "root diff" },
        { ...repos[1], diff: "slash diff" },
        { ...repos[2], diff: "dash diff" },
      ],
    },
  });
  const data = written[0].data;
  assertEquals([data.bytes, data.truncated, data.fileVersion], [15, true, 1]);
  const { repositories: storedRepos = [] } = resources.diff.schema.parse(data);
  assertEquals(storedRepos.length, 3);
  const repoFiles = storedRepos.map((r) => String(r.fileName));
  assertEquals(new Set(["thread-diff-patch-thread-1", ...repoFiles]).size, 4);
  assertEquals(files(), {
    "thread-diff-patch-thread-1": "é\n\n[truncated]",
    [repoFiles[0]]: "root diff",
    [repoFiles[1]]: "slash diff",
    [repoFiles[2]]: "dash diff",
  });
  assertEquals(JSON.stringify(data).includes("root diff"), false);
});

Deno.test("an unexpected reply is refused without quoting it", async () => {
  const { written, files, error } = await run("threadDiff", {
    threadId: "t",
    toTurnCount: 1,
  }, { "orchestration.getFullThreadDiff": { ...diff, diff: ["hunter2"] } });
  assertEquals(error instanceof T3TransportError, true);
  assertEquals(Deno.inspect(error).includes("hunter2"), false);
  assertEquals([written, files()], [[], {}]);
});

const share = {
  url: "https://x.example.com/guest#credential",
  share: {
    id: "share-1",
    host: "x.example.com",
    createdAt: "2026-12-15T00:00:00.000Z",
    expiresAt: "2026-12-16T00:00:00.000Z",
    guestName: null,
    messages: [],
  },
};
const webhook = {
  path: "/api/hooks/task-1/secret-token",
  url: "https://relay.example.com/task-1/secret-token",
  hasSecret: true,
};
const secrets = [
  {
    method: "createGuestShare",
    args: { threadId: "thread-1" },
    payload: { threadId: "thread-1" },
    tag: "guestShare.create",
    reply: share,
    spec: "guestShare",
    name: "guest-share-thread-1",
    hidden: "credential",
  },
  {
    method: "rotateWebhookToken",
    args: { scheduledTaskId: "task-1" },
    payload: { id: "task-1" },
    tag: "scheduledTasks.rotateWebhookToken",
    reply: { task: { id: "task-1", prompt: "Go.", webhook } },
    spec: "webhook",
    name: "webhook-task-1",
    hidden: "secret-token",
  },
] as const;

for (
  const { method, args, payload, tag, reply, spec, name, hidden } of secrets
) {
  Deno.test(`${method} stores its secret only in secret fields`, async () => {
    const { calls, written } = await run(method, args, { [tag]: reply });
    assertEquals(calls, [{ kind: "call", target: tag, payload }]);
    assertEquals(written.map((each) => each.name), [name]);
    const fields = resources[spec].schema.shape as Record<
      string,
      { meta(): { sensitive?: boolean } | undefined }
    >;
    const plain = Object.entries(written[0].data)
      .filter(([key]) => !fields[key].meta()?.sensitive);
    assertEquals(JSON.stringify(plain).includes(hidden), false);
    assertEquals(JSON.stringify(written).includes(hidden), true);
  });

  Deno.test(`${method} without a vault fails without its secret`, async () => {
    const { written, error } = await run(method, args, { [tag]: reply }, spec);
    assertEquals(error instanceof T3CodeError, true);
    assertEquals(error!.message.includes("has a vault"), true);
    assertEquals(Deno.inspect(error).includes(hidden), false);
    assertEquals(written, []);
  });
}

Deno.test("a rotated webhook without T3 Connect has only a path", async () => {
  const { written } = await run("rotateWebhookToken", {
    scheduledTaskId: "task-1",
  }, {
    "scheduledTasks.rotateWebhookToken": {
      task: { webhook: { ...webhook, url: null } },
    },
  });
  const data = written[0].data;
  assertEquals(["url" in data, data.path], [false, webhook.path]);
});

Deno.test("webhook deliveries ask for every outcome", async () => {
  const delivery = {
    id: "d1",
    taskId: "task-1",
    receivedAt: "now",
    method: "POST",
    contentType: null,
    bodyBytes: 2,
    outcome: "accepted",
    signatureVerified: false,
    missingFields: [],
    error: null,
  };
  const { calls, written } = await run("webhookDeliveries", {
    scheduledTaskId: "task-1",
  }, {
    "scheduledTasks.listWebhookDeliveries": {
      deliveries: [{ ...delivery, body: "private" }],
    },
  });
  assertEquals(calls[0].payload, { id: "task-1", acceptAnyOutcome: true });
  assertEquals(written[0].name, "webhook-deliveries-task-1");
  assertEquals(JSON.stringify(written).includes("private"), false);
});

Deno.test("workflow definitions are read whole or by file", async () => {
  const replies = { "workflows.getDefinition": definitions };
  const all = await run("getWorkflowDef", {}, replies);
  assertEquals(all.calls[0].payload, {});
  const { files: listedFiles } = resources.workflowDefs.schema.parse(
    all.written[0].data,
  );
  assertEquals(listedFiles.map(({ name }) => name), ["a.ts", "b.ts"]);
  const [fileA, fileB] = listedFiles.map((f) => String(f.fileName));
  assertEquals(listedFiles.map((f) => f.fileVersion), [1, 1]);
  assertEquals(all.files(), {
    [fileA]: "a",
    [fileB]: "b",
  });

  const one = await run("getWorkflowDef", { name: "b.ts" }, replies);
  assertEquals(one.calls[0].payload, {});
  assertEquals(one.written[0].name, "workflow-def-b-ts");
  const { files } = one.written[0].data as typeof definitions;
  assertEquals(files.map(({ name }) => name), ["b.ts"]);
  assertEquals(one.files(), { [fileB]: "b" });

  // Files differing only in punctuation stay distinct.
  const pair = await run("getWorkflowDef", {}, {
    "workflows.getDefinition": {
      ...definitions,
      files: [
        {
          name: "nightly.build.ts",
          workflows: [],
          problems: [],
          source: "dot",
        },
        {
          name: "nightly-build.ts",
          workflows: [],
          problems: [],
          source: "dash",
        },
      ],
    },
  });
  const { files: pairFiles } = resources.workflowDefs.schema.parse(
    pair.written[0].data,
  );
  assertEquals(new Set(pairFiles.map((f) => f.fileName)).size, 2);

  const none = await run("getWorkflowDef", { name: "c.ts" }, replies);
  assertEquals(none.error?.message.includes("c.ts"), true);
  assertEquals(none.written, []);
});

Deno.test("a definition is saved from text or a repository file", async () => {
  const tag = "workflows.saveDefinition";
  const reply = { [tag]: { changed: true, problems: [] } };
  const inline = await run(
    "saveWorkflowDef",
    { name: "a.ts", source: "" },
    reply,
  );
  assertEquals(inline.calls[0].payload, { name: "a.ts", source: "" });
  assertEquals(inline.written[0].name, "workflow-change-a-ts");

  const file = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(file, "export {};");
    const args = { name: "a.ts", sourceFile: file };
    const { calls } = await run("saveWorkflowDef", args, reply);
    assertEquals(calls[0].payload, { name: "a.ts", source: "export {};" });
  } finally {
    await Deno.remove(file);
  }

  const { ctx, calls } = setupServer(reply);
  await assertRejects(
    () => methods.saveWorkflowDef.execute({ name: "a.ts" }, ctx),
    T3CodeError,
    "exactly one of source and sourceFile",
  );
  assertEquals(calls, []);
});

Deno.test("a definition change that does not take effect fails after it is stored", async () => {
  const problems = [{ message: "Unexpected token.", line: 3 }];
  const saved = await run("saveWorkflowDef", { name: "a.ts", source: "{" }, {
    "workflows.saveDefinition": { changed: true, problems },
  });
  assertEquals(
    saved.error?.message,
    "a.ts was changed, but T3 Code does not run the new version. Unexpected token.",
  );
  assertEquals(saved.written[0].data.problems, problems);

  const deleted = await run("deleteWorkflowDef", { name: "a.ts" }, {
    "workflows.deleteDefinition": { changed: false, problems: [] },
  });
  assertEquals(deleted.calls[0].payload, { name: "a.ts" });
  assertEquals(deleted.error?.message, "a.ts was not changed.");
  assertEquals(deleted.written[0].data.action, "delete");
});

Deno.test("serverInfo reads the public descriptor without the token", async () => {
  const path = "/.well-known/t3/environment";
  const { calls, written } = await run("serverInfo", {}, {
    [path]: {
      environmentId: "env-1",
      label: "Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.2.3",
      orchestrationProtocolVersion: 2,
      capabilities: { threadSettlement: true },
    },
  });
  assertEquals(calls, [{
    kind: "http",
    target: path,
    payload: { authorize: false },
  }]);
  assertEquals(written[0].data.serverVersion, "1.2.3");
});

Deno.test("a failed request stores nothing", async () => {
  const { written, error } = await run("hostResources", {}, {
    "server.getHostResources": new T3TransportError("down"),
  });
  assertEquals(error?.message, "down");
  assertEquals(written, []);
});
