// SPDX-License-Identifier: MIT
/**
 * Runs the extension's methods against a snapshot instead of a server.
 *
 * Replies are made from the snapshot's schemas, so a run shows what the
 * extension sends, whether it can use what T3 Code returns, and which fields it
 * reads. The contract tests judge the first two, and the report uses the third
 * to leave out changes that do not matter here.
 * @module
 */
import { z } from "npm:zod@4";
import {
  child,
  isObject,
  type Json,
  type JsonObject,
} from "../../scripts/spec_report.ts";
import type { BehaviorContext } from "../extensions/behaviors/_lib/behavior.ts";
import type { CliRunner } from "../extensions/behaviors/_lib/cli.ts";
import { CliBackend } from "../extensions/behaviors/_lib/cli_tools.ts";
import {
  T3Client,
  type ToolBackend,
} from "../extensions/behaviors/_lib/client.ts";
import type { HttpOptions } from "../extensions/behaviors/_lib/mcp.ts";
import type { ServerBackend } from "../extensions/behaviors/_lib/rpc.ts";
import type { JsonRecord } from "../extensions/behaviors/_lib/schemas.ts";
import { behavior as environment } from "../extensions/behaviors/environment.ts";
import { behavior as forge } from "../extensions/behaviors/forge.ts";
import { behavior as host } from "../extensions/behaviors/host.ts";
import { behavior as ops } from "../extensions/behaviors/ops.ts";
import { behavior as project } from "../extensions/behaviors/project.ts";
import { behavior as runner } from "../extensions/behaviors/runner.ts";
import { behavior as schedule } from "../extensions/behaviors/schedule.ts";
import { behavior as thread } from "../extensions/behaviors/thread.ts";
import { behavior as widget } from "../extensions/behaviors/widget.ts";
import { behavior as workflow } from "../extensions/behaviors/workflow.ts";
import { webhook } from "../extensions/webhooks/t3code_events.ts";
import { examples, problems, SchemaError } from "./json_schema.ts";
import type { Snapshot } from "./snapshot.ts";
import { COMMANDS } from "./surface.ts";

/** Behaviors that call MCP tools or the `t3` command. */
export const toolBehaviors = {
  environment,
  forge,
  project,
  runner,
  schedule,
  thread,
  widget,
  workflow,
};
/** Behaviors that use the environment API instead. */
export const serverBehaviors = { host, ops };
export const allBehaviors = { ...toolBehaviors, ...serverBehaviors };

interface AnyMethod {
  description: string;
  arguments: z.ZodObject;
  // deno-lint-ignore no-explicit-any
  execute: (args: any, ctx: any) => Promise<unknown>;
}
export interface Method extends AnyMethod {
  label: string;
  usesServer: boolean;
  globalNames: string[];
  resources: Record<string, { schema: z.ZodObject }>;
}
export const allMethods: Method[] = Object.entries(allBehaviors).flatMap(
  ([name, behavior]) =>
    Object.entries<AnyMethod>(behavior.methods).map(([method, definition]) => ({
      ...definition,
      label: `${name}.${method}`,
      usesServer: name in serverBehaviors,
      globalNames: Object.keys(behavior.globalArguments.shape),
      resources: behavior.resources,
    })),
);

/** The smallest valid arguments of each method that requires some. */
export const MINIMAL = new Map(Object.entries<JsonObject>({
  "environment.unlink": { linkedEnvironmentId: "e" },
  "environment.updateMcpServer": { name: "tracker", server: null },
  "forge.linkPr": { threadId: "t" },
  "forge.linkPrs": { threadId: "t", urls: ["u"] },
  "forge.unlinkPr": { threadId: "t" },
  "forge.unlinkPrs": { threadId: "t", states: ["open"] },
  "forge.listThreadPrs": { threadId: "t" },
  "forge.watchPr": { threadId: "t" },
  "forge.unwatchPr": { threadId: "t" },
  "forge.writePrGuides": { pullRequests: [{ number: 1 }] },
  "host.previewList": { threadId: "t" },
  "host.previewOpen": { threadId: "t" },
  "host.previewClose": { threadId: "t" },
  "host.deviceDetail": { deviceId: "d" },
  "host.deviceOpen": { threadId: "t", deviceId: "d", platform: "ios" },
  "host.deviceClose": { threadId: "t" },
  "host.deviceShutdown": { deviceId: "d", platform: "ios" },
  "host.deviceAction": { deviceId: "d", action: { type: "shake" } },
  "host.terminalOpen": { threadId: "t", cwd: "/" },
  "host.terminalWrite": { threadId: "t", data: "ls" },
  "host.terminalClose": { threadId: "t" },
  "host.transcribe": { audio: "AAAA" },
  "ops.usageSummary": { sinceDay: "2026-11-01", untilDay: "2026-12-02" },
  "ops.createGuestShare": { threadId: "t" },
  "ops.turnDiff": { threadId: "t", fromTurnCount: 0, toTurnCount: 1 },
  "ops.threadDiff": { threadId: "t", toTurnCount: 1 },
  "ops.saveWorkflowDef": { name: "w" },
  "ops.deleteWorkflowDef": { name: "w" },
  "ops.webhookDeliveries": { scheduledTaskId: "s" },
  "ops.rotateWebhookToken": { scheduledTaskId: "s" },
  "project.read": { projectId: "p" },
  "project.create": { title: "P" },
  "project.update": { projectId: "p" },
  "project.delete": { projectId: "p" },
  "project.clone": { destinationPath: "/p" },
  "project.listWorktrees": { threadId: "t" },
  "runner.send": { threadId: "t" },
  "runner.search": { query: "slow" },
  "schedule.delete": { scheduledTaskId: "s" },
  "schedule.runNow": { scheduledTaskId: "s" },
  "thread.attach": { files: [{ path: "a" }] },
  "thread.forceStop": { runId: "r" },
  "thread.organize": { action: "pin" },
  "thread.queue": { action: "list" },
  "widget.set": { title: "W", elements: [{ type: "text", text: "Hi" }] },
  "widget.delete": { id: "w" },
  "workflow.start": { workflow: "w", idempotencyKey: "i" },
  "workflow.read": { runId: "r" },
  "workflow.signal": { value: 1 },
  "workflow.withdraw": { runId: "r", wait: "w" },
  "workflow.resume": { runId: "r" },
  "workflow.cancel": { runId: "r" },
  "workflow.storeSet": { key: "k", value: 1 },
  "workflow.storeDelete": { key: "k" },
  "workflow.triggerHook": { workflow: "w" },
}));

// Replies

/**
 * Paths a method read, such as `output.threads[].title`, and whether it asked
 * for the field by name. Otherwise it only copied every field there was.
 */
export type Reads = Map<string, boolean>;

/** Note every field read from a value, and from the values inside it. */
function watch<T>(value: T, path: string, reads: Reads): T {
  if (!(value instanceof Object)) return value;
  const listed = new Set<PropertyKey>();
  return new Proxy(value, {
    // Listing fields looks each one up here before reading it.
    getOwnPropertyDescriptor(target, key) {
      listed.add(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    get(target, key, receiver) {
      const found = Reflect.get(target, key, receiver);
      const name = String(key);
      // Methods and symbols are the language's, not T3 Code's.
      if (found instanceof Function || name.startsWith("Symbol(")) return found;
      if (Array.isArray(target)) {
        return name === "length" ? found : watch(found, `${path}[]`, reads);
      }
      const next = `${path}.${name}`;
      const named = !listed.delete(key);
      reads.set(next, named || reads.get(next) === true);
      return watch(found, next, reads);
    },
  });
}

/** Parts of a reply that a method needs before it does anything else. */
const FIXED = new Map<string, JsonObject>([
  // Otherwise a wait asks again until its time is up.
  ["t3_thread_wait", { timedOut: false }],
  // A handoff moves only the thread that owns the token.
  ["t3_thread_list", { currentThreadId: "t" }],
]);
/** What each workflow action returns; the tool's schema does not say. */
const WORKFLOW_REPLIES = new Map<string, string[]>([
  ["hooks", ["hooks"]],
  ["list", ["runs"]],
  ["questions", ["questions"]],
  ["signal", ["delivery"]],
  ["store", ["entries"]],
  ["store_delete", []],
  ["store_set", []],
]);

function toolSchema(entry: JsonObject, args: JsonObject): JsonObject {
  if (isObject(entry.recorded)) {
    // Only some actions could be recorded; the rest are taken as objects.
    const found = entry.recorded[String(args.action)] ??
      (args.action === undefined
        ? Object.values(entry.recorded)[0]
        : { type: "object" });
    return isObject(found) ? found : {};
  }
  const { output } = entry;
  if (!isObject(output)) throw new Error("The tool has no output schema.");
  const properties = child(output, "properties");
  if (!("runs" in properties && "entries" in properties)) return output;
  const required = WORKFLOW_REPLIES.get(String(args.action)) ??
    ["run", "steps"];
  const present = Object.fromEntries(
    required.map((name) => {
      const field = child(properties, name);
      const given = (value: Json | undefined) =>
        [value ?? []].flat().filter((item) => item !== null && item !== "null");
      const narrowed: JsonObject = { ...field, type: given(field.type) };
      if (field.enum !== undefined) narrowed.enum = given(field.enum);
      return [name, narrowed];
    }),
  );
  return { ...output, required, properties: { ...properties, ...present } };
}

/** Remember what `make` returns for one part of a snapshot. */
function memo<T>(make: (part: JsonObject, key: string) => T) {
  const known = new WeakMap<JsonObject, Map<string, T>>();
  return (part: JsonObject, key = ""): T => {
    const made = known.get(part) ?? new Map<string, T>();
    known.set(part, made);
    const found = made.get(key) ?? make(part, key);
    made.set(key, found);
    return found;
  };
}
const repliesTo = memo((schema) => examples(schema));
const toolReplies = memo((entry, action) =>
  examples(toolSchema(entry, action ? { action } : {}))
);

// Stand-ins for the server

/** One request a method made. `schema` says what T3 Code accepts. */
export interface Sent {
  via: "tool" | "command" | "rpc" | "http";
  name: string;
  value: Json;
  schema: Json;
}

/** Output that commands printed, with how to watch what is parsed from it. */
type Printed = Map<string, Map<string, <T>(value: T) => T>>;

/** Everything seen while methods ran. */
export class Trace {
  readonly sent: Sent[] = [];
  constructor(
    /** Fields read, by `part/label`, as paths within that record. */
    readonly reads: Map<string, Reads> = new Map(),
    private readonly printed: Printed = new Map(),
  ) {}
  /** Most replies that any one request could get. */
  replies = 1;

  readsOf(item: string): Reads {
    const found = this.reads.get(item) ?? new Map();
    this.reads.set(item, found);
    return found;
  }

  /** Note what is read from a command's output once it is parsed. */
  prints(item: string, path: string, text: string): void {
    const known = this.printed.get(text) ?? new Map();
    this.printed.set(text, known);
    known.set(
      `${item} ${path}`,
      <T>(value: T) => watch(value, path, this.readsOf(item)),
    );
  }

  /** Reply number `index` for a schema, noting what is read from it. */
  reply(item: string, path: string, schema: Json, index: number): Json {
    const replies = isObject(schema) ? repliesTo(schema) : [];
    return this.choose(item, path, replies, index);
  }
  choose(item: string, path: string, all: Json[], index: number): Json {
    this.replies = Math.max(this.replies, all.length);
    const reads = this.readsOf(item);
    // An RPC whose reply is not described returns nothing of use.
    return watch(all[index % all.length] ?? null, path, reads);
  }
}

/** A tool, RPC or route the release does not have. */
export class NotOffered extends Error {}

function entryOf(part: JsonObject, label: string): JsonObject {
  const entry = part[label];
  if (!isObject(entry)) throw new NotOffered(label);
  return entry;
}

function fakeTools(
  snapshot: Snapshot,
  trace: Trace,
  index: number,
): ToolBackend {
  return {
    kind: "mcp",
    callTool: (name, rawArgs) => {
      const args = JSON.parse(JSON.stringify(rawArgs)) as JsonObject;
      const entry = snapshot.tools[name];
      trace.sent.push({
        via: "tool",
        name,
        value: args,
        schema: isObject(entry) ? entry.input : null,
      });
      if (!isObject(entry)) return Promise.reject(new NotOffered(name));
      const path = entry.recorded === undefined ? "output" : "recorded";
      const found = toolReplies(entry, String(args.action ?? ""));
      const replies = (found.length ? found : [{}]).map((reply) =>
        isObject(reply) ? { ...reply, ...FIXED.get(name) } : reply
      );
      return Promise.resolve(
        trace.choose(`tools/${name}`, path, replies, index),
      );
    },
    close: () => Promise.resolve(),
  };
}

function fakeServer(
  snapshot: Snapshot,
  trace: Trace,
  index: number,
): ServerBackend {
  const ask: ServerBackend["call"] = (tag, payload) => {
    const entry = snapshot.api[`RPC ${tag}`];
    trace.sent.push({
      via: "rpc",
      name: tag,
      value: JSON.parse(JSON.stringify(payload)),
      schema: isObject(entry) ? entry.payload : null,
    });
    if (!isObject(entry)) return Promise.reject(new NotOffered(tag));
    const item = `api/RPC ${tag}`;
    return Promise.resolve(
      trace.reply(item, "success", entry.success, index),
    );
  };
  return {
    call: ask,
    first: ask,
    httpJson: (path, { method = "GET", body } = {}) => {
      const route = `${method} ${path}`;
      const entry = entryOf(snapshot.api, `HTTP ${route}`);
      trace.sent.push({
        via: "http",
        name: route,
        value: body ? [...body] : null,
        schema: {},
      });
      return Promise.resolve(
        trace.reply(
          `api/HTTP ${route}`,
          "success",
          entry.success,
          index,
        ),
      );
    },
  };
}

const PLACEHOLDERS: [RegExp, string][] = [
  [/<id>/g, "id-1"],
  [/<time>/g, "2026-12-01T00:00:00.000Z"],
  [/<(\w+)>/g, "/$1"],
];
const fill = (text: Json | undefined): string =>
  PLACEHOLDERS.reduce(
    (text, [from, to]) => text.replace(from, to),
    String(text ?? ""),
  );

/** Say that the shown thread had ended, as the recorded one had. */
function settled(label: string, json: Json): Json {
  if (label !== "t3 thread show" || !isObject(json)) return json;
  const properties = child(json, "properties");
  const thread = child(properties, "thread");
  const status = { enum: ["failed"] };
  return {
    ...json,
    properties: {
      ...properties,
      thread: {
        ...thread,
        properties: { ...child(thread, "properties"), status },
      },
    },
  };
}

/** Split a command line the way `t3` reads it, for comparison with its help. */
export function describeCommand(args: string[]): JsonObject {
  const end = args.indexOf("--");
  const before = end < 0 ? args : args.slice(0, end);
  return {
    flags: Object.fromEntries(
      before.filter((arg) => arg.startsWith("--")).map((arg) => {
        const [name, ...value] = arg.split("=");
        return [name, value.length ? value.join("=") : true];
      }),
    ),
    arguments: end < 0 ? [] : args.slice(end + 1),
  };
}

/** How a command line breaks what the command's help lists. */
function commandProblems({ value, schema }: Sent): string[] {
  const listed = child(schema, "flags");
  const given = Object.entries<Json>(child(value, "flags"));
  const wrong = given.flatMap(([flag, text]) => {
    const kind = listed[flag];
    if (kind === undefined) return [`${flag}: is not a known flag`];
    if (kind === "boolean") {
      return text === true ? [] : [`${flag}: takes no value`];
    }
    if (text === true) return [`${flag}: needs a value`];
    if (kind === "integer") {
      return /^-?\d+$/.test(String(text)) ? [] : [`${flag}: is not an integer`];
    }
    // Any other kind than text is a list of choices.
    return kind === "string" || String(kind).split(", ").includes(String(text))
      ? []
      : [`${flag}: is ${JSON.stringify(text)}, not one of ${kind}`];
  });
  const count = (value: Json) =>
    isObject(value) && Array.isArray(value.arguments)
      ? value.arguments.length
      : 0;
  return count(value) > count(schema)
    ? [...wrong, `takes ${count(schema)} arguments, not ${count(value)}`]
    : wrong;
}

/** How a request breaks what the release accepts. */
export function requestProblems(sent: Sent): string[] {
  if (sent.schema === null) return ["is not offered"];
  if (sent.via === "command") return commandProblems(sent);
  const optionalNulls = sent.via === "tool";
  return problems(sent.schema, sent.value, { optionalNulls });
}

function fakeCommands(
  snapshot: Snapshot,
  trace: Trace,
  index: number,
): CliRunner {
  return ({ args }) => {
    const line = args.filter((arg) => !arg.startsWith("--")).join(" ");
    const name =
      COMMANDS.filter((command) => `${line} `.startsWith(`${command} `))
        .sort((a, b) => b.length - a.length)[0] ?? line;
    const label = `t3 ${name}`;
    const entry = snapshot.commands[label];
    trace.sent.push({
      via: "command",
      name,
      value: describeCommand(args),
      schema: isObject(entry) ? entry : null,
    });
    if (!isObject(entry)) return Promise.reject(new NotOffered(label));
    // Only a command that waits reports on a run that failed.
    const waits = args.includes("--wait");
    const all = Object.entries(child(entry, "results")).flatMap(
      ([name, result]) => {
        if (!isObject(result) || (result.exit !== 0) !== waits) return [];
        const texts = result.json === undefined
          ? [undefined]
          : examples(settled(label, result.json));
        return texts.map((json) => ({ name, result, json }));
      },
    );
    if (!all.length) throw new Error(`${label} has no recorded result.`);
    trace.replies = Math.max(trace.replies, all.length);
    const { name: result, result: { exit, text, stderr }, json } =
      all[index % all.length];
    const stdout = json === undefined ? fill(text) : JSON.stringify(json);
    if (json !== undefined) {
      trace.prints(`commands/${label}`, `results.${result}.json`, stdout);
    }
    return Promise.resolve({
      code: Number(exit),
      stdout,
      stderr: fill(stderr),
    });
  };
}

/**
 * Watch values parsed from a command's output while `run` works. A command's
 * reply is text, so what is read from it shows only once it is parsed.
 */
async function watchingOutput<T>(
  printed: Printed,
  run: () => Promise<T>,
): Promise<T> {
  const parse = JSON.parse;
  JSON.parse = (text, ...rest) =>
    [...printed.get(text)?.values() ?? []]
      .reduce((value, watched) => watched(value), parse(text, ...rest));
  try {
    return await run();
  } finally {
    JSON.parse = parse;
  }
}

// Running methods

/** A folder, and a file in it, for arguments that name a file to read. */
const REPO_DIR = new URL(".", import.meta.url).pathname;
const FILE = "surface.ts";

/** Arguments that let a method get past its own checks to its requests. */
const NEEDED = new Map(Object.entries<JsonObject>({
  "environment.setTheme": { themeId: "ocean" },
  "environment.updatePreferences": { enableProviderUpdateChecks: true },
  "forge.linkPr": { prUrl: "https://example.com/1" },
  "forge.readPrGuide": { prUrl: "https://example.com/1" },
  "forge.unlinkPr": { prUrl: "https://example.com/1" },
  "forge.unwatchPr": { prUrl: "https://example.com/1" },
  "forge.watchPr": { prUrl: "https://example.com/1" },
  "forge.writePrGuides": { pullRequests: [{ url: "https://example.com/1" }] },
  "host.transcribe": { audio: "AAAAAAAAAAAAAAAA", mimeType: "audio/pcm" },
  "ops.saveWorkflowDef": { source: "given" },
  "project.create": { workspaceRoot: "/w" },
  "project.update": { title: "given" },
  "runner.review": { projectId: "p", prompt: "given" },
  "runner.run": { projectId: "p", prompt: "given" },
  "runner.send": { prompt: "given" },
  "schedule.create": {
    projectId: "p",
    prompt: "given",
    schedule: { type: "interval", everyMs: 3_600_000 },
  },
  "thread.answerPending": { requestId: "r" },
  "thread.attach": { files: [{ path: FILE }] },
  "thread.send": { prompt: "given" },
  "thread.start": { projectId: "p", prompt: "given" },
  "workflow.signal": { runId: "r", wait: "w" },
  "workflow.triggerHook": { workflow: "x" },
}));
export const argumentsFor = ({ label }: Method): JsonObject => ({
  ...MINIMAL.get(label),
  ...NEEDED.get(label),
});

/** Arguments that only work in place of others, or name a file that exists. */
const INSTEAD = new Map(
  Object.entries<{ without?: string[]; set: JsonObject }>({
    files: { set: { files: [FILE] } },
    promptFile: { without: ["prompt"], set: { promptFile: FILE } },
    sourceFile: { without: ["source"], set: { sourceFile: FILE } },
    waitTimeoutMs: { set: { waitTimeoutMs: 200 } },
    "schedule.create scheduledTaskId": {
      without: ["projectId"],
      set: { scheduledTaskId: "x" },
    },
    "thread.attach files": {
      set: { files: [{ path: FILE, name: "x", mimeType: "text/plain" }] },
    },
    "workflow.signal channel": {
      without: ["runId", "wait"],
      set: { workflow: "x", channel: "x" },
    },
    "workflow.signal workflow": {
      without: ["runId", "wait"],
      set: { workflow: "x", channel: "x" },
    },
  }),
);

/**
 * A method's arguments with one of them changed at a time, to each kind of
 * value it takes. `changed` is empty for the arguments the rest start from.
 */
export function variants(
  method: Method,
): { changed: string; args: JsonObject }[] {
  const base = argumentsFor(method);
  const schema = z.toJSONSchema(method.arguments, {
    io: "input",
  }) as JsonObject;
  const found = [{ changed: "", args: base }];
  for (const [name, field] of Object.entries(child(schema, "properties"))) {
    const instead = INSTEAD.get(`${method.label} ${name}`) ?? INSTEAD.get(name);
    if (instead) {
      const { without = [], set } = instead;
      const kept = Object.entries(base).filter(([key]) =>
        !without.includes(key)
      );
      found.push({
        changed: name,
        args: { ...Object.fromEntries(kept), ...set },
      });
      continue;
    }
    for (const value of examples(field, schema, 0, name)) {
      found.push({ changed: name, args: { ...base, [name]: value } });
    }
  }
  return found;
}

export interface Run {
  method: Method;
  args: JsonObject;
  /** Which of the possible replies every request gets. */
  index?: number;
  /** Use the local `t3` command instead of MCP. */
  local?: boolean;
}

/** Run one method once. It throws what the method throws. */
async function exercise(
  snapshot: Snapshot,
  trace: Trace,
  { method, args, index = 0, local = false }: Run,
): Promise<void> {
  const { label, resources } = method;
  const threadId = label.startsWith("thread.") && label !== "thread.start"
    ? { threadId: "t" }
    : {};
  const http: HttpOptions = {
    url: "https://t3.example.com/mcp",
    timeoutMs: 1_000,
    maxResponseBytes: 1_000_000,
    fetch: (url, { method, body = null, headers } = {}) => {
      if (url.endsWith("/mcp")) return Promise.resolve(new Response(null));
      const { pathname } = new URL(url);
      const entry = snapshot.tools["(workflow webhook)"];
      trace.sent.push({
        via: "http",
        name: `${method} ${pathname}`,
        value: [String(body), Object.fromEntries(new Headers(headers))],
        schema: {},
      });
      return Promise.resolve(
        Response.json(
          trace.reply("tools/(workflow webhook)", "", entry, index),
        ),
      );
    },
  };
  const ctx = {
    globalArgs: threadId,
    repoDir: REPO_DIR,
    signal: new AbortController().signal,
    logger: { info() {} },
    // What Swamp does with a record before it stores one.
    writeResource: (spec: string, name: string, data: JsonRecord) => {
      resources[spec].schema.parse(data);
      return Promise.resolve({ name });
    },
    createFileWriter: (_spec: string, name: string) => ({
      writeText: () => Promise.resolve({ name }),
    }),
    readResource: () =>
      Promise.resolve(
        label === "thread.start"
          ? null
          : { threadId: "t", runId: "r", link: null, environmentId: null },
      ),
    deleteResource: () => Promise.resolve(),
    t3Server: fakeServer(snapshot, trace, index),
  } satisfies Omit<BehaviorContext, "globalArgs"> & JsonRecord;
  // A wait through the local command pauses this long before it looks, and
  // must not run out before it starts.
  const wait = "waitTimeoutMs" in method.arguments.shape
    ? { waitTimeoutMs: local ? 100 : 60_000 }
    : {};
  const backend = local
    ? new CliBackend({
      ...http,
      t3Bin: "t3",
      baseDir: "/data",
      run: fakeCommands(snapshot, trace, index),
    })
    : fakeTools(snapshot, trace, index);
  const t3Client = new T3Client(backend, undefined, local ? undefined : http);
  const parsed = method.arguments.parse({ ...wait, ...args });
  await method.execute(parsed, { ...ctx, t3Client });
}

/** Hand every event the release sends to the webhook handler. */
function exerciseEvents({ events }: Snapshot, trace: Trace): void {
  const handler = webhook.createHandler({});
  const receive = (item: string, changes: JsonObject, index = 0) => {
    const body = trace.reply(
      `events/${item}`,
      "body",
      child(events[item], "body"),
      index,
    );
    handler.respond({
      body: handler.transform({ ...body as JsonObject, ...changes }, {}),
    });
  };
  receive("(handshake)", { type: "verification" });
  for (const [name, payload] of Object.entries(events)) {
    if (name.startsWith("(")) continue;
    trace.replies = 1;
    for (let index = 0; index < trace.replies; index++) {
      const data = trace.reply(`events/${name}`, "", payload, index);
      receive("(delivery)", { name, data });
    }
  }
}

/** What one method did with one set of arguments and one set of replies. */
export interface Outcome extends Required<Run> {
  /** The argument that differs from the method's usual ones, if any does. */
  changed: string;
  sent: Sent[];
  error?: unknown;
}
export interface Survey {
  outcomes: Outcome[];
  reads: Trace["reads"];
}

/** Run every method with every argument it takes and every reply it can get. */
export async function survey(snapshot: Snapshot): Promise<Survey> {
  const reads: Trace["reads"] = new Map();
  const printed: Printed = new Map();
  const all = allMethods.flatMap((method) =>
    variants(method).flatMap((variant) =>
      (method.usesServer ? [false] : [false, true])
        .map((local) => ({ method, local, ...variant }))
    )
  );
  const runAll = async ({ changed, ...run }: typeof all[number]) => {
    const trace = new Trace(reads, printed);
    const outcomes: Outcome[] = [];
    for (let index = 0; index < trace.replies; index++) {
      const start = trace.sent.length;
      let error: unknown;
      try {
        await exercise(snapshot, trace, { ...run, index });
      } catch (caught) {
        if (caught instanceof SchemaError) throw caught;
        error = caught;
      }
      const sent = trace.sent.slice(start);
      outcomes.push({ ...run, index, changed, sent, error });
    }
    return outcomes;
  };
  // Side by side, so that methods that wait do so at the same time.
  const outcomes = await watchingOutput(
    printed,
    () => Promise.all(all.map(runAll)),
  );
  exerciseEvents(snapshot, new Trace(reads));
  return { outcomes: outcomes.flat(), reads };
}
