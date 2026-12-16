// SPDX-License-Identifier: MIT
/**
 * Records what one T3 Code release accepts and returns, as far as the extension
 * uses it. Tool calls, commands and RPCs go through the extension's own
 * clients, so what is recorded is what the extension would meet.
 * @module
 */
import { z } from "npm:zod@4";
import {
  compare,
  fetchText,
  isObject,
  type Json,
  type JsonObject,
  normalizeSpec,
  parseObject,
} from "../../scripts/spec_report.ts";
import { uploadFile } from "../extensions/behaviors/_lib/attachments.ts";
import type { CliResult, CliRunner } from "../extensions/behaviors/_lib/cli.ts";
import { CliBackend } from "../extensions/behaviors/_lib/cli_tools.ts";
import { T3Client } from "../extensions/behaviors/_lib/client.ts";
import {
  T3AuthError,
  T3CodeError,
  T3ToolError,
  T3TransportError,
} from "../extensions/behaviors/_lib/errors.ts";
import {
  MCP_PROTOCOL_VERSION,
  McpClient,
} from "../extensions/behaviors/_lib/mcp.ts";
import { RpcClient } from "../extensions/behaviors/_lib/rpc.ts";
import type { JsonRecord } from "../extensions/behaviors/_lib/schemas.ts";
import { webhook } from "../extensions/webhooks/t3code_events.ts";
import type { Wanted } from "./dump_contracts.ts";
import { examples, infer, simplify } from "./json_schema.ts";
import type { Snapshot } from "./snapshot.ts";
import { COMMANDS, ROUTES, RPCS, TOOLS } from "./surface.ts";
import {
  findRelease,
  type Release,
  run,
  Throwaway,
  until,
} from "./throwaway.ts";

const LIMITS = { timeoutMs: 30_000, maxResponseBytes: 16_777_216 };
/** The revision that T3 Code offers events on. */
const EVENTS_PROTOCOL = "2026-07-28";

/** Workflows that wait, fail, and start from a webhook. */
const WORKFLOWS = `
const { workflow, ask, step, webhook, WebhookRequest } = T3;
const payload = Schema.Struct({ n: Schema.Number });
export const asks = workflow("asks", { version: 1, payload },
  Effect.fn(function* () {
    yield* ask("go", { title: "Go?", choices: ["yes", "no"] });
    return { done: true };
  }));
export const fails = workflow("fails", { version: 1, payload, resumeAfter: [] },
  Effect.fn(function* () {
    yield* step("fail", { returns: Schema.Void, retry: { times: 0 } },
      Effect.fail("on purpose"));
  }));
export const hooked = workflow("hooked",
  { version: 1, payload: WebhookRequest, triggers: [webhook("ping")] },
  Effect.fn(function* () { return { done: true }; }));
`;

// Wire plumbing the extension has no client for

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function postJson(url: string, body: Json): Promise<JsonObject> {
  const path = new URL(url).pathname;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(LIMITS.timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}.`);
  return parseObject(text, path);
}

/** Connect as an outside MCP client, approving the sign-in with a pairing code. */
async function signIn(server: Throwaway): Promise<string> {
  const pairing = await server.t3Json([
    "auth",
    "pairing",
    "create",
    "--json",
    `--base-dir=${server.dataDir}`,
  ]);
  const redirect = "http://127.0.0.1/callback";
  const { client_id } = await postJson(`${server.origin}/oauth/mcp/register`, {
    client_name: "swamp-extensions check",
    redirect_uris: [redirect],
  });
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const { redirectTo } = await postJson(`${server.origin}/oauth/mcp/decision`, {
    authorization: {
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      code_challenge: base64Url(new Uint8Array(digest)),
      code_challenge_method: "S256",
    },
    decision: {
      _tag: "pairing-code",
      access: "full-access",
      code: pairing.credential,
    },
  });
  const response = await fetch(`${server.origin}/oauth/mcp/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(String(redirectTo)).searchParams.get("code") ?? "",
      redirect_uri: redirect,
      client_id: String(client_id),
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(LIMITS.timeoutMs),
  });
  return need((await response.json()).access_token, "access token");
}

/** Send one MCP request and return its result. */
async function mcpRequest(
  server: Throwaway,
  token: string,
  { method, params, headers = {} }: {
    method: string;
    params: JsonObject;
    headers?: Record<string, string>;
  },
): Promise<{ result: JsonObject; session: string | null }> {
  const response = await fetch(`${server.origin}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      // A notification carries no id, and gets no reply.
      id: method.startsWith("notifications/") ? undefined : 1,
      method,
      params,
    }),
    signal: AbortSignal.timeout(LIMITS.timeoutMs),
  });
  const session = response.headers.get("mcp-session-id");
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`MCP ${method} answered HTTP ${response.status}.`);
  }
  if (!text) return { result: {}, session };
  const data = text.startsWith("{") ? text : text.split("\n")
    .filter((line) => line.startsWith("data:")).at(-1)?.slice(5) ?? "";
  const { result } = parseObject(data, `The reply to MCP ${method}`);
  if (!isObject(result)) throw new Error(`MCP ${method} returned an error.`);
  return { result, session };
}

// Normalizing what the server says

/** Replaces values that differ between runs and machines with their kind. */
type Scrub = (text: string) => string;

function scrubber(server: Throwaway, version: string): Scrub {
  const known: [string, string][] = [
    [server.workDir, "<folder>"],
    [server.dataDir, "<data>"],
    [server.origin, "<origin>"],
    [version, "<version>"],
  ];
  const id = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\b[0-9a-f]{32}\b/gi;
  const time = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g;
  return (text) =>
    known.reduce((text, [from, to]) => text.replaceAll(from, to), text)
      .replace(id, "<id>").replace(time, "<time>").trim();
}

/** A command's outcome: the shape of JSON it printed, or its exact wording. */
function describeResult(
  { code, stdout, stderr }: CliResult,
  scrub: Scrub,
): JsonObject {
  const described: JsonObject = { exit: code };
  if (stdout.trim()) {
    try {
      described.json = normalizeSpec(infer(JSON.parse(stdout)));
    } catch {
      // A refused command prints its help, which is recorded on its own.
      if (code === 0) described.text = scrub(stdout);
    }
  }
  // A failed run's JSON carries its error, which here comes from the provider.
  const repeated = code !== 0 && described.json !== undefined;
  if (stderr.trim() && !repeated) described.stderr = scrub(stderr);
  return described;
}

type CommandHelp = { arguments: string[]; flags: JsonObject };

/** Read the arguments and flags that `--help` lists for a command. */
export function parseHelp(help: string): CommandHelp {
  const section = (name: string): string[] => {
    const body = help.split(/^(?=[A-Z][A-Z ]+$)/m)
      .find((part) => part.startsWith(`${name}\n`)) ?? "";
    return body.split("\n").slice(1).filter((line) => line.trim());
  };
  if (!section("USAGE").length) throw new Error("t3 printed no usage.");
  const flags = section("FLAGS").map((line): [string, string] => {
    const [names, kind = ""] = line.trim().split(/\s{2,}/)[0]
      .split(/\s(?=[^-])/);
    const choices = line.match(/\(choices: ([^)]+)\)/)?.[1];
    return [
      names.split(", ").find((name) => name.startsWith("--")) ?? names,
      choices ?? (kind || "boolean"),
    ];
  });
  return {
    arguments: section("ARGUMENTS").map((line) =>
      line.trim().split(/\s{2,}/)[0]
    ),
    flags: Object.fromEntries(flags.sort(([a], [b]) => compare(a, b))),
  };
}

// Recording

/** Runs the extension's tool calls as commands and records each outcome. */
class CommandRecorder {
  readonly results = new Map<string, JsonObject>();
  #last?: CliResult;
  readonly #backend: CliBackend;

  constructor(server: Throwaway, private readonly scrub: Scrub) {
    const run: CliRunner = async ({ args, stdin }) => {
      this.#last = await server.t3(args, { stdin });
      return this.#last;
    };
    this.#backend = new CliBackend({
      ...LIMITS,
      t3Bin: "t3",
      baseDir: server.dataDir,
      run,
    });
  }

  /**
   * Call a tool and record what its command did as `name`. What the extension
   * makes of it does not matter here: the contract tests decide that.
   */
  async call(
    command: string,
    name: string,
    tool: string,
    args: JsonRecord,
    wait = false,
  ): Promise<JsonObject> {
    let reply: unknown;
    this.#last = undefined;
    try {
      reply = wait
        ? await this.#backend.callAndWait(tool, args, LIMITS.timeoutMs)
        : await this.#backend.callTool(tool, args);
    } catch (error) {
      // A command that never ran is a failed check, not an outcome.
      if (!this.#last || !(error instanceof T3CodeError)) throw error;
    }
    const results = this.results.get(command) ?? {};
    results[name] = describeResult(this.#last!, this.scrub);
    this.results.set(command, results);
    return isObject(reply as Json) ? reply as JsonObject : {};
  }

  /** Ask without recording, to follow work until it settles. */
  async ask(tool: string, args: JsonRecord): Promise<JsonObject> {
    return await this.#backend.callTool(tool, args) as JsonObject;
  }
}

/** Use an id that later steps need, or stop: nothing after it would be true. */
function need(value: Json | undefined, what: string): string {
  const found = z.string().min(1).safeParse(value);
  if (found.success) return found.data;
  throw new Error(`T3 Code returned no ${what}, so the check cannot go on.`);
}

async function recordCommands(
  server: Throwaway,
  scrub: Scrub,
): Promise<{ items: JsonObject; projectId: string; threadId: string }> {
  const recorder = new CommandRecorder(server, scrub);
  const { workDir } = server;

  await Deno.mkdir(`${workDir}/project`);
  await Deno.mkdir(`${workDir}/other`);
  const project = await recorder.call(
    "project add",
    "added",
    "t3_project_create",
    { title: "Probe", workspaceRoot: `${workDir}/project` },
  );
  const projectId = need(project.id, "project id");
  for (const name of ["renamed", "same name"]) {
    await recorder.call("project rename", name, "t3_project_update", {
      projectId,
      title: "Renamed",
    });
  }
  const other = await recorder.ask("t3_project_create", {
    title: "Other",
    workspaceRoot: `${workDir}/other`,
  });
  await recorder.call("project remove", "removed", "t3_project_delete", {
    projectId: need(other.id, "project id"),
    force: true,
  });

  await recorder.call("environment list", "none", "t3_environment_links", {});
  await recorder.call(
    "environment unlink",
    "unknown",
    "t3_environment_unlink",
    { environmentId: "missing" },
  );
  await recorder.call("theme set", "set", "t3_theme_set", { themeId: "ocean" });

  const modelSelection = { instanceId: "codex", model: "gpt-5" };
  const started = await recorder.call(
    "thread start",
    "started",
    "t3_thread_launch",
    { projectId, title: "Probe", message: "Hello", modelSelection },
  );
  const threadId = need(started.threadId, "thread id");
  const failed = (id: string) =>
    until("the turn to fail", async () => {
      const { thread } = await recorder.ask("t3_thread_read", { threadId: id });
      return isObject(thread) && thread.status === "failed" ? true : undefined;
    });
  await failed(threadId);
  await recorder.call("thread start", "run failed", "t3_thread_launch", {
    projectId,
    title: "Waited for",
    message: "Hello",
    modelSelection,
    outputSchema: { type: "object", properties: {} },
  }, true);
  await recorder.call("thread send", "queued", "t3_thread_send", {
    threadId,
    message: "Again",
  });
  await failed(threadId);
  await recorder.call("thread send", "run failed", "t3_thread_send", {
    threadId,
    message: "Once more",
    outputSchema: { type: "object", properties: {} },
  }, true);
  await recorder.call("thread list", "listed", "t3_thread_list", { projectId });
  await recorder.call("thread show", "failed", "t3_thread_read", { threadId });
  await recorder.call("thread configure", "read", "t3_thread_configure", {
    threadId,
  });

  await recordWorkflows(recorder);

  const items: JsonObject = {};
  for (const command of COMMANDS) {
    const help = await server.t3([...command.split(" "), "--help"]);
    // An unknown command prints the help of the group it would be in.
    if (help.code !== 0 || !help.stdout.includes(`\n  t3 ${command} `)) {
      continue;
    }
    items[`t3 ${command}`] = {
      ...parseHelp(help.stdout),
      results: recorder.results.get(command) ?? {},
    };
  }
  return { items, projectId, threadId };
}

async function recordWorkflows(recorder: CommandRecorder): Promise<void> {
  const call = (
    command: string,
    name: string,
    action: string,
    args: JsonRecord = {},
  ) =>
    recorder.call(`workflow ${command}`, name, "t3_workflow", {
      action,
      ...args,
    });
  const start = async (workflow: string, status: string, name?: string) => {
    const args = { workflow, input: { n: 1 }, idempotencyKey: name ?? status };
    const reply = name
      ? await call("start", name, "start", args)
      : await recorder.ask("t3_workflow", { action: "start", ...args });
    const run = isObject(reply.run) ? reply.run : {};
    const runId = need(run.runId, "workflow run id");
    await until(`a run to be ${status}`, async () => {
      const { run } = await recorder.ask("t3_workflow", {
        action: "read",
        runId,
      });
      return isObject(run) && run.status === status ? true : undefined;
    });
    return runId;
  };

  const asked = await start("asks", "waiting", "started");
  await call("show", "waiting", "read", { runId: asked });
  await call("questions", "asked", "questions");
  await call("signal", "delivered", "signal", {
    runId: asked,
    wait: "go",
    value: { choice: "yes" },
  });
  await call("signal", "kept", "signal", {
    workflow: "asks",
    channel: "later",
    value: 1,
  });
  const withdrawn = { runId: await start("asks", "waiting"), wait: "go" };
  await call("withdraw", "withdrawn", "withdraw", withdrawn);
  await call("withdraw", "not open", "withdraw", withdrawn);
  const paused = await start("fails", "paused");
  await call("show", "paused", "read", { runId: paused });
  await call("resume", "resumed", "resume", { runId: paused });
  await call("cancel", "cancelled", "cancel", { runId: paused });
  await call("list", "last page", "list");
  await call("list", "more", "list", { limit: 1 });
  await call("hooks", "listed", "hooks");
  await call("store set", "set", "store_set", { key: "k", value: { n: 1 } });
  await call("store list", "listed", "store");
  await call("store delete", "deleted", "store_delete", { key: "k" });
}

/** Describe what a call returned, or the code of the failure it reported. */
async function outcome(call: () => Promise<unknown>): Promise<Json> {
  try {
    return infer(await call() as Json);
  } catch (error) {
    if (error instanceof T3ToolError) return { error: error.code };
    throw error;
  }
}

/** Ask for every tool the server lists to an outside client. */
async function listTools(
  server: Throwaway,
  token: string,
): Promise<{ protocolVersion: Json; listed: Map<string, JsonObject> }> {
  const { result, session } = await mcpRequest(server, token, {
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "swamp-t3code", version: "1.0.0" },
    },
  });
  const headers: Record<string, string> = {};
  if (session) headers["mcp-session-id"] = session;
  await mcpRequest(server, token, {
    method: "notifications/initialized",
    params: {},
    headers,
  });
  const listed = new Map<string, JsonObject>();
  let cursor: Json | undefined;
  do {
    const { result: page } = await mcpRequest(server, token, {
      method: "tools/list",
      params: cursor === undefined ? {} : { cursor },
      headers,
    });
    for (const tool of Array.isArray(page.tools) ? page.tools : []) {
      if (isObject(tool)) listed.set(String(tool.name), tool);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  if (!listed.size) throw new Error("T3 Code listed no MCP tools.");
  return { protocolVersion: result.protocolVersion, listed };
}

async function recordTools(
  server: Throwaway,
  token: string,
  { projectId, threadId }: { projectId: string; threadId: string },
): Promise<JsonObject> {
  const { protocolVersion, listed } = await listTools(server, token);
  const http = { ...LIMITS, url: `${server.origin}/mcp` };
  const mcp = new McpClient({ ...http, token });
  const client = new T3Client(mcp, undefined, http);
  const limited = new McpClient({ ...http, token, modeLimit: "auto/default" });
  try {
    const call = (tool: string, args: JsonRecord) =>
      outcome(() => mcp.callTool(tool, args));
    // These tools list no output schema, so the replies stand in for one.
    const recorded = new Map<string, JsonObject>([
      ["t3_thread_configure", {
        read: await call("t3_thread_configure", { threadId }),
      }],
      ["t3_thread_organize", {
        pin: await call("t3_thread_organize", { threadId, action: "pin" }),
      }],
      ["t3_queue", {
        list: await call("t3_queue", { threadId, action: "list" }),
      }],
      ["t3_pending_request", {
        list: await call("t3_pending_request", { threadId, action: "list" }),
      }],
    ]);
    const items: JsonObject = {};
    for (const name of TOOLS) {
      const tool = listed.get(name);
      if (!tool) continue;
      const entry: JsonObject = { input: simplify(tool.inputSchema) };
      items[name] = entry;
      if (tool.outputSchema) entry.output = simplify(tool.outputSchema);
      else entry.recorded = recorded.get(name) ?? {};
    }

    const file = `${server.workDir}/note.txt`;
    await Deno.writeTextFile(file, "Hello");
    await uploadFile(client, { path: file }, server.workDir);
    const { hooks } = await mcp.callTool("t3_workflow", {
      action: "hooks",
    }) as { hooks: { path: string }[] };
    const launch = (backend: McpClient) =>
      outcome(() =>
        backend.callTool("t3_thread_launch", {
          projectId,
          title: "Limited",
          runtimeMode: "full-access",
        })
      );
    return {
      ...items,
      "(connection)": {
        protocolVersion,
        failure: await call("t3_thread_read", { threadId: "missing" }),
        // The header caps what this client may ask for.
        "T3-Mode-Limit": await launch(limited),
      },
      "(upload)": "accepted",
      "(workflow webhook)": infer(JSON.parse(
        await client.post(hooks[0].path, {
          body: "{}",
          headers: { "content-type": "application/json" },
        }),
      )),
    };
  } finally {
    await Promise.all([mcp.close(), limited.close()]);
  }
}

/** Subscribe the extension's webhook handler and record what reaches it. */
async function recordEvents(
  server: Throwaway,
  token: string,
): Promise<JsonObject> {
  const request = async (method: string, params: JsonObject) => {
    const headers = new Map([
      ["mcp-protocol-version", EVENTS_PROTOCOL],
      ["mcp-method", method],
    ]);
    if (params.name) headers.set("mcp-name", String(params.name));
    const { result } = await mcpRequest(server, token, {
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": EVENTS_PROTOCOL,
          "io.modelcontextprotocol/clientInfo": {
            name: "swamp-t3code",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/events": {} },
          },
        },
      },
      headers: Object.fromEntries(headers),
    });
    return result;
  };
  const { events } = await request("events/list", {});
  if (!Array.isArray(events) || !events.length) {
    throw new Error("T3 Code listed no events.");
  }
  const items: JsonObject = {};
  for (const event of events) {
    if (isObject(event)) {
      items[String(event.name)] = simplify(event.payloadSchema ?? {});
    }
  }

  const secret = `whsec_${
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  }`;
  const handler = webhook.createHandler({});
  const deliveries: JsonObject[] = [];
  const receiver = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (request) => {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const body = JSON.parse(new TextDecoder().decode(bytes));
    const reply = handler.respond({
      body: handler.transform(body, Object.fromEntries(request.headers)),
    });
    deliveries.push({
      signed: await handler.verify(bytes, request.headers, secret),
      headers: [...request.headers.keys()]
        .filter((name) => /^(webhook|x-mcp)-/.test(name)).sort(),
      body: infer(body),
    });
    return Response.json(reply?.body ?? {}, { status: reply?.status ?? 200 });
  });
  try {
    const name = "workflow.run_started";
    await request("events/subscribe", {
      name,
      arguments: {},
      delivery: {
        mode: "webhook",
        url: `http://127.0.0.1:${receiver.addr.port}/events`,
        secret,
      },
      ttlMs: 600_000,
    });
    await server.t3Json([
      "workflow",
      "start",
      "--json",
      `--base-dir=${server.dataDir}`,
      '--input={"n":1}',
      "--key=event",
      "--",
      "asks",
    ]);
    await until(
      "an event",
      () => Promise.resolve(deliveries.length > 1 ? true : undefined),
    );
  } finally {
    await receiver.shutdown();
  }
  return {
    ...items,
    "(handshake)": deliveries[0],
    "(delivery)": deliveries[1],
  };
}

/** Read the server API's schemas from the source at the release's commit. */
async function readContracts(
  { commit }: Release,
  server: Throwaway,
): Promise<JsonObject> {
  const source = `https://raw.githubusercontent.com/pingdotgg/t3code/${commit}`;
  const workspace = await fetchText(`${source}/pnpm-workspace.yaml`);
  const effect = workspace.match(/^ {2}effect: "?([\w.-]+)"?$/m)?.[1];
  if (!effect) throw new Error("T3 Code's source names no effect version.");
  const importMap = `${server.workDir}/import-map.json`;
  await Deno.writeTextFile(
    importMap,
    JSON.stringify({
      imports: {
        "t3code-contracts": `${source}/packages/contracts/src/index.ts`,
        effect: `npm:effect@${effect}`,
        "effect/": `npm:/effect@${effect}/`,
      },
    }),
  );
  const wanted: Wanted = { rpc: RPCS, http: ROUTES };
  let problem = "";
  // Downloads are kept between attempts, so each one gets further.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { code, stdout, stderr } = await run(Deno.execPath(), {
      args: [
        "run",
        "--quiet",
        "--no-config",
        "--no-lock",
        "--no-prompt",
        "--no-check",
        `--import-map=${importMap}`,
        new URL("./dump_contracts.ts", import.meta.url).href,
        JSON.stringify(wanted),
      ],
      cwd: server.workDir,
      env: { HOME: server.workDir, DENO_DIR: `${server.workDir}/deno` },
      timeoutMs: 120_000,
    });
    if (code === 0) return parseObject(stdout, "The server API's schemas");
    problem = stderr.slice(-1_000);
  }
  throw new Error(`Could not read the server API's schemas: ${problem}`);
}

/**
 * Whether T3 Code let a failed request in and then could not do what it asked.
 * A defect does not tell: T3 Code also answers with one when it cannot read the
 * request, which it does before it looks at the scope.
 */
export function wasLetIn(error: T3CodeError): boolean {
  if (error instanceof T3ToolError) {
    return !["defect", "interrupted"].includes(error.code);
  }
  return error instanceof T3TransportError &&
    [400, 415, 422].includes(error.status ?? 0);
}

/** The scope a refused request asks for, or nothing when it was let in. */
async function missingScope(
  request: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await request();
  } catch (error) {
    if (error instanceof T3CodeError && wasLetIn(error)) return;
    const scope = error instanceof T3AuthError &&
      error.message.match(/needs (?:a token with )?([\w:-]+)/);
    if (!scope) throw error;
    return scope[1];
  }
}

/** Connect to the server API with a token that has only these scopes. */
async function connect(
  server: Throwaway,
  scopes: string[],
): Promise<RpcClient> {
  const { code, stdout } = await server.t3([
    "auth",
    "session",
    "issue",
    "--token-only",
    "--ttl=10m",
    `--base-dir=${server.dataDir}`,
    ...scopes.map((scope) => `--scope=${scope}`),
  ]);
  if (code !== 0) throw new Error("T3 Code issued no session token.");
  return new RpcClient({
    ...LIMITS,
    url: server.origin,
    token: stdout.trim(),
  });
}

/** The RPC that checks more than its first missing scope. */
const SEVERAL_SCOPES = "guestShare.create";

async function recordServerApi(
  release: Release,
  server: Throwaway,
): Promise<JsonObject> {
  const contracts = await readContracts(release, server);
  // A token that can open the connection and do nothing else.
  const powerless = await connect(server, ["relay:read"]);

  const rpcScopes = async (tag: string, payload: Json): Promise<string[]> => {
    // A payload without fields has a schema that says nothing about it.
    const [example = {}] = examples(payload) as JsonObject[];
    const ask = (client: RpcClient) =>
      missingScope(() => client.call(tag, example));
    const first = await ask(powerless);
    if (!first) return [];
    const second = tag === SEVERAL_SCOPES &&
      await ask(await connect(server, [first]));
    return second ? [first, second].sort() : [first];
  };
  const routeScopes = async (route: string): Promise<string[]> => {
    const [method, path] = route.split(" ");
    const scope = await missingScope(() =>
      powerless.httpJson(
        path,
        method === "POST" ? { method, body: new Uint8Array(8) } : {},
      )
    );
    return scope ? [scope] : [];
  };

  const items: JsonObject = {};
  for (const tag of RPCS) {
    const contract = contracts[tag];
    if (!isObject(contract)) continue;
    const payload = simplify(contract.payload);
    items[`RPC ${tag}`] = {
      ...contract,
      payload,
      success: simplify(contract.success),
      scopes: await rpcScopes(tag, payload),
    };
  }
  for (const route of ROUTES) {
    const contract = contracts[route];
    if (!isObject(contract)) continue;
    const item: JsonObject = { success: simplify(contract.success) };
    if (route.includes("/voice/")) item.scopes = await routeScopes(route);
    items[`HTTP ${route}`] = item;
  }
  return items;
}

/** Run a release, the latest stable one by default, and record it. */
export async function observe(version?: string): Promise<Snapshot> {
  const release = await findRelease(version);
  console.error(`Checking T3 Code ${release.version} (${release.commit}).`);
  return await Throwaway.with(release, async (server) => {
    await Deno.mkdir(`${server.dataDir}/workflows`, { recursive: true });
    await Deno.writeTextFile(
      `${server.dataDir}/workflows/check.ts`,
      WORKFLOWS,
    );
    await until("the workflows to load", async () => {
      const { code, stdout } = await server.t3([
        "workflow",
        "hooks",
        "--json",
        `--base-dir=${server.dataDir}`,
      ]);
      return code === 0 && stdout.includes("hooked") ? true : undefined;
    });
    const scrub = scrubber(server, release.version);
    const token = await signIn(server);
    const commands = await recordCommands(server, scrub);
    const tools = await recordTools(server, token, commands);
    const events = await recordEvents(server, token);
    const api = await recordServerApi(release, server);
    const normalize = (items: JsonObject) => normalizeSpec(items) as JsonObject;
    return {
      release,
      tools: normalize(tools),
      commands: commands.items,
      events: normalize(events),
      api: normalize(api),
    };
  });
}
