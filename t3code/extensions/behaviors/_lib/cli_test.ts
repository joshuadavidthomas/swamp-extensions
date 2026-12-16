// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import {
  type CliHost,
  type CliRequest,
  type CliResult,
  resolveT3Bin,
  runCli,
} from "./cli.ts";
import { CliBackend } from "./cli_tools.ts";
import { createClient } from "./client.ts";
import {
  T3AuthError,
  T3CodeError,
  T3ToolError,
  T3TransportError,
  T3WaitingForInputError,
} from "./errors.ts";
import {
  ConnectionSchema,
  type JsonRecord,
  type JsonValue,
  type ThreadDetail,
} from "./schemas.ts";

const host = (env: Record<string, string>, installed = false): CliHost => ({
  env: (name) => env[name],
  exists: () => Promise.resolve(installed),
});

const ok = (
  value: JsonValue,
  extra: Partial<CliResult> = {},
): CliResult => {
  const text = z.string().safeParse(value);
  return {
    code: 0,
    stdout: text.success ? text.data : JSON.stringify(value),
    stderr: "",
    ...extra,
  };
};

function fake(...results: CliResult[]) {
  const requests: CliRequest[] = [];
  const run = (request: CliRequest) => {
    requests.push(request);
    return Promise.resolve(results.length > 1 ? results.shift()! : results[0]);
  };
  const backend = new CliBackend({
    t3Bin: "t3",
    timeoutMs: 1_000,
    maxResponseBytes: 10_000,
    run,
  });
  return { backend, requests, run };
}

const shell = (script: string, extra: Partial<CliRequest> = {}) =>
  runCli({
    bin: "/bin/sh",
    args: ["-c", script],
    timeoutMs: 5_000,
    maxOutputBytes: 1_000,
    ...extra,
  });

Deno.test("t3 is found in order: setting, T3_BIN, home, PATH", async () => {
  const env = { T3_BIN: "/env/t3", HOME: "/home/me" };
  assertEquals(await resolveT3Bin("/set/t3", host(env, true)), "/set/t3");
  assertEquals(await resolveT3Bin(undefined, host(env, true)), "/env/t3");
  const home = { HOME: "/home/me" };
  assertEquals(
    await resolveT3Bin(undefined, host(home, true)),
    "/home/me/.local/bin/t3",
  );
  assertEquals(await resolveT3Bin(undefined, host(home)), "t3");
});

Deno.test("a process gets stdin and returns its output and exit code", async () => {
  const result = await shell("cat; echo problem >&2; exit 2", {
    stdin: "hello",
  });
  assertEquals(result, { code: 2, stdout: "hello", stderr: "problem\n" });
});

Deno.test("a process that ignores its input still reports its exit code", async () => {
  const result = await shell("exit 3", { stdin: "x".repeat(1_000_000) });
  assertEquals(result.code, 3);
});

Deno.test("a slow process is killed", async () => {
  await assertRejects(
    () => shell("exec sleep 30", { timeoutMs: 100 }),
    T3TransportError,
    "timed out after 100 ms",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
});

Deno.test("too much output stops the process", async () => {
  await assertRejects(
    () => shell("exec yes"),
    T3TransportError,
    "exceeded 1000 bytes",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
});

Deno.test("a missing executable is explained", async () => {
  await assertRejects(
    () => shell("", { bin: "/nonexistent/t3" }),
    T3TransportError,
    "set t3Bin",
  );
});

Deno.test("launch maps to thread start with the prompt on stdin", async () => {
  const reply = { threadId: "t", projectId: "p", runId: "r" };
  const { run, requests } = fake(ok(reply));
  const client = createClient(
    ConnectionSchema.parse({ t3Bin: "t3", baseDir: "/data" }),
    { runCli: run, cwd: "/repo" },
  );
  assertEquals(client.transport, "cli");
  await client.launch({
    projectId: "-odd",
    title: "-x",
    generateTitle: undefined,
    modelSelection: {
      instanceId: "codex",
      model: "m",
      options: { fastMode: true, reasoningEffort: "high" },
    },
    workspaceStrategy: { type: "worktree", baseRef: "main", branch: "b" },
    message: "--help",
  });
  assertEquals(requests[0].args, [
    "thread",
    "start",
    "--json",
    "--base-dir=/data",
    "--title=-x",
    "--provider=codex",
    "--model=m",
    "--option=fastMode=true",
    "--option=reasoningEffort=high",
    "--worktree=main",
    "--branch=b",
    "--",
    "-odd",
    "-",
  ]);
  assertEquals(requests[0].stdin, "--help");
  assertEquals(requests[0].cwd, "/repo");
});

Deno.test("settings the command cannot apply are refused", async (t) => {
  const { backend, requests } = fake(ok({}));
  const base = { projectId: "p", title: "t", message: "m" };
  const cases: [string, JsonRecord, string][] = [
    ["t3_thread_launch", { ...base, runtimeMode: "auto" }, "runtimeMode"],
    ["t3_thread_launch", { title: "t" }, "projectId"],
    ["t3_thread_launch", {
      ...base,
      workspaceStrategy: { type: "worktree", startFromOrigin: true },
    }, "startFromOrigin"],
    ["t3_thread_launch", {
      ...base,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/w" },
    }, "worktreePath"],
    ["t3_thread_send", { threadId: "t", mode: "steer" }, "mode steer"],
    ["t3_thread_read", { threadId: "t", environmentId: "e" }, "environmentId"],
    ["t3_widget_set", {}, "no equivalent"],
    ["t3_project_create", { title: "T" }, "needs workspaceRoot"],
    ["t3_project_create", {
      title: "T",
      workspaceRoot: "/w",
      createWorkspaceRootIfMissing: true,
    }, "createWorkspaceRootIfMissing"],
    ["t3_project_update", { projectId: "p" }, "Set title"],
    [
      "t3_project_update",
      { projectId: "p", title: "T", pinned: true },
      "pinned",
    ],
    ["t3_project_list", {}, "no equivalent"],
    ["t3_theme_set", { themeId: "t3", appearance: "dark" }, "appearance"],
    ["t3_theme_set", {}, "Set themeId"],
    ["t3_theme_read", {}, "no equivalent"],
    ["t3_mcp_server_update", { name: "a", server: null }, "no equivalent"],
    ["schedule_task", {}, "no equivalent"],
    ["link_pull_request", {}, "no equivalent"],
    // Its cursor is text, unlike those of the tools that t3 can stand in for.
    ["list_thread_pull_requests", { cursor: "c" }, "no equivalent"],
  ];
  for (const [tool, args, message] of cases) {
    await t.step(`${tool}: ${message}`, async () => {
      await assertRejects(
        () => backend.callTool(tool, args),
        T3CodeError,
        message,
      );
    });
  }
  assertEquals(requests.length, 0);
});

Deno.test("a waiting run is reported from exit 2", async () => {
  const outcome = {
    threadId: "t",
    runId: "r",
    status: "waiting",
    reply: null,
    error: null,
  };
  const { run, requests } = fake(ok(outcome, { code: 2 }));
  const client = createClient(ConnectionSchema.parse({ t3Bin: "t3" }), {
    runCli: run,
  });
  const result = await client.sendBlocking("t3_thread_send", {
    threadId: "t",
    message: "m",
    outputSchema: { type: "object" },
  }, { timeoutMs: 90_000 });
  assertEquals(result?.status, "waiting_for_answer");
  assertEquals(requests[0].args.includes("--wait"), true);
  assertEquals(requests[0].timeoutMs, 90_000);
});

Deno.test("exit 2 without output still says who is waiting", async () => {
  const { backend } = fake(ok("", { code: 2 }));
  await assertRejects(
    () => backend.callAndWait("t3_thread_send", { threadId: "t-9" }, 1_000),
    T3WaitingForInputError,
    "t-9",
  );
});

Deno.test("the output schema file lasts as long as the command", async () => {
  let path = "";
  const backend = new CliBackend({
    t3Bin: "t3",
    timeoutMs: 1_000,
    maxResponseBytes: 1_000,
    run: async ({ args }) => {
      path = args.find((arg) => arg.startsWith("--output-schema="))!
        .split("=")[1];
      assertEquals(await Deno.readTextFile(path), '{"type":"object"}');
      return ok({ threadId: "t" });
    },
  });
  await backend.callTool("t3_thread_send", {
    threadId: "t",
    message: "m",
    outputSchema: { type: "object" },
  });
  await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
});

const show = (
  thread: Partial<z.input<typeof ThreadDetail>>,
  error: string | null = null,
) =>
  ok({
    thread: {
      threadId: "t",
      projectId: "p",
      title: "T",
      status: "running",
      latestRunId: "r",
      pendingRequestCount: 0,
      itemCount: 2,
      ...thread,
    },
    messages: [
      { role: "user", runId: "r", text: "Hi" },
      { role: "assistant", runId: "r", text: "Done." },
    ],
    error,
  });

async function followed(...results: CliResult[]) {
  const { run } = fake(...results);
  const client = createClient(ConnectionSchema.parse({ t3Bin: "t3" }), {
    runCli: run,
  });
  const started = await client.launch({
    projectId: "p",
    title: "T",
    message: "m",
  });
  return await client.waitForRun(started, { timeoutMs: 20 });
}

const started = ok({ threadId: "t", projectId: "p", runId: "r" });

Deno.test("waiting polls thread show and reads the reply", async () => {
  const run = await followed(started, show({ status: "completed" }));
  assertEquals([run.status, run.reply], ["completed", "Done."]);
});

Deno.test("a failed run carries its error", async () => {
  const run = await followed(started, show({ status: "failed" }, "Broke."));
  assertEquals([run.status, run.error], ["failed", "Broke."]);
});

Deno.test("a newer run is never mistaken for the awaited one", async () => {
  await assertRejects(
    () => followed(started, show({ status: "completed", latestRunId: "r2" })),
    T3CodeError,
    "started run r2",
  );
});

type WorkflowArgs = {
  action: string;
  channel?: string;
  idempotencyKey?: string;
  input?: JsonRecord;
  key?: string;
  limit?: number;
  runId?: string;
  value?: JsonValue;
  wait?: string;
  workflow?: string;
};

Deno.test("workflow actions map to t3 workflow commands", async (t) => {
  const cases: [WorkflowArgs, CliResult, string[], unknown][] = [
    [
      { action: "start", workflow: "w", idempotencyKey: "k", input: { n: 1 } },
      ok({ run: 1 }),
      ["start", "--json", '--input={"n":1}', "--key=k", "--", "w"],
      { run: 1 },
    ],
    [
      { action: "list", limit: 1 },
      ok([{ runId: "r" }], { stderr: "More runs follow: pass --before r" }),
      ["list", "--json", "--limit=1"],
      { runs: [{ runId: "r" }], more: true },
    ],
    [
      { action: "signal", runId: "r", wait: "w", value: -1 },
      ok("Already delivered.\n"),
      ["signal", "--run=r", "--wait=w", "--", "-1"],
      { delivery: "delivered", alreadyDelivered: true },
    ],
    [
      { action: "signal", workflow: "w", channel: "c", value: 1 },
      ok("Kept until a run waits for it.\n"),
      ["signal", "--workflow=w", "--channel=c", "--", "1"],
      { delivery: "buffered" },
    ],
    [
      { action: "withdraw", runId: "r", wait: "w" },
      ok({ run: 1 }, { stderr: 'Run r has no open question "w"' }),
      ["withdraw", "--json", "--run=r", "--wait=w"],
      { run: 1, withdrawal: "not_open" },
    ],
    [
      { action: "store", key: "a/" },
      ok([]),
      ["store", "list", "--json", "--", "a/"],
      { entries: [], more: false },
    ],
    [
      { action: "store_set", key: "a", value: "b" },
      ok("Set a."),
      ["store", "set", "--", "a", '"b"'],
      {},
    ],
  ];
  for (const [args, reply, command, expected] of cases) {
    await t.step(args.action, async () => {
      const { backend, requests } = fake(reply);
      assertEquals(await backend.callTool("t3_workflow", args), expected);
      assertEquals(requests[0].args, ["workflow", ...command]);
    });
  }
});

Deno.test("project, environment, and theme tools map to t3 commands", async (t) => {
  const added = { id: "p-1", title: "A (b)", workspaceRoot: "/w/a.b" };
  const create = { title: "A (b)", workspaceRoot: "/w/a.b" };
  const add = ["project", "add", "--title=A (b)", "--", "/w/a.b"];
  const rename = { projectId: "/w", title: "-New" };
  const link = { environmentId: "e-1", label: "Box", urls: ["https://b"] };
  const unlink = (removed: boolean, endedThere: boolean) => ({
    environmentId: "e-1",
    removed,
    endedThere,
  });
  const cases: [string, JsonRecord, string, string[], unknown][] = [
    [
      "t3_project_create",
      create,
      "Added project p-1 (A (b)) at /w/a.b.\n",
      add,
      added,
    ],
    [
      "t3_project_create",
      create,
      "Added project p-1 (A (b)) at /w/a.b. It also covers 2 other folders.\n",
      add,
      added,
    ],
    [
      "t3_project_create",
      create,
      "Unarchived project p-1 (A (b)) at /w/a.b.\n",
      add,
      added,
    ],
    [
      "t3_project_update",
      rename,
      "Renamed project p-1 to -New.\n",
      ["project", "rename", "--", "/w", "-New"],
      { id: "p-1", title: "-New" },
    ],
    [
      "t3_project_update",
      rename,
      "Project p-1 is already named -New.\n",
      ["project", "rename", "--", "/w", "-New"],
      { id: "p-1", title: "-New" },
    ],
    [
      "t3_project_delete",
      { projectId: "p-1", force: true },
      "Removed project p-1 (A (b)).\n",
      ["project", "remove", "--force", "--", "p-1"],
      { id: "p-1", title: "A (b)" },
    ],
    [
      "t3_environment_links",
      {},
      JSON.stringify([link]),
      ["environment", "list", "--json"],
      { links: [link] },
    ],
    [
      "t3_environment_unlink",
      { environmentId: "e-1" },
      "Forgot e-1 and ended its session there.\n",
      ["environment", "unlink", "--", "e-1"],
      unlink(true, true),
    ],
    [
      "t3_environment_unlink",
      { environmentId: "e-1" },
      "Forgot e-1. It did not answer, so revoke it there.\n",
      ["environment", "unlink", "--", "e-1"],
      unlink(true, false),
    ],
    [
      "t3_environment_unlink",
      { environmentId: "e-1" },
      "No linked environment e-1.\n",
      ["environment", "unlink", "--", "e-1"],
      unlink(false, false),
    ],
    [
      "t3_theme_set",
      { themeId: "nightfall" },
      'Environment theme set to "nightfall" in /s.json.\n',
      ["theme", "set", "--", "nightfall"],
      { themeId: "nightfall", published: false },
    ],
  ];
  for (const [tool, args, stdout, command, expected] of cases) {
    await t.step(`${tool}: ${stdout.trim()}`, async () => {
      const { backend, requests } = fake(ok(stdout));
      assertEquals(await backend.callTool(tool, args), expected);
      assertEquals(requests[0].args, command);
    });
  }
});

Deno.test("unrecognized text says the change may have been made", async () => {
  const { backend } = fake(ok("Done."));
  await assertRejects(
    () => backend.callTool("t3_project_delete", { projectId: "p" }),
    T3TransportError,
    "Check T3 Code before repeating it",
  );
});

Deno.test("command failures carry stderr", async () => {
  const { backend } = fake(ok("", { code: 1, stderr: "No running server." }));
  await assertRejects(
    () => backend.callTool("t3_workflow", { action: "hooks" }),
    T3ToolError,
    "No running server.",
  );
});

Deno.test("cli thread list slices with cursor and limit", async () => {
  const { backend } = fake(ok([{ id: "a" }, { id: "b" }, { id: "c" }]));
  assertEquals(
    await backend.callTool("t3_thread_list", { cursor: 1, limit: 1 }),
    { threads: [{ id: "b" }], nextCursor: 2, total: 3 },
  );
});

Deno.test("cli thread read refuses activity view", async () => {
  const { backend } = fake(ok({}));
  await assertRejects(
    () =>
      backend.callTool("t3_thread_read", { threadId: "t-1", view: "activity" }),
    T3CodeError,
    "activity",
  );
});

Deno.test("the transport follows url unless it is set", () => {
  const client = (args: z.input<typeof ConnectionSchema>) => () =>
    createClient(ConnectionSchema.parse(args)).transport;
  const url = "https://t3.example.com/mcp";
  assertEquals(client({ url, token: "x" })(), "mcp");
  assertEquals(client({ url, token: "x", transport: "cli" })(), "cli");
  for (
    const [args, kind] of [
      [{ url }, T3AuthError],
      [{ transport: "mcp" }, T3CodeError],
      [{ modeLimit: "auto/default" }, T3CodeError],
    ] as const
  ) {
    let error: unknown;
    try {
      client(args)();
    } catch (caught) {
      error = caught;
    }
    assertEquals(error instanceof kind, true);
  }
});
