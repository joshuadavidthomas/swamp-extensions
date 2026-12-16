// SPDX-License-Identifier: MIT
/** Test doubles shared by the behavior tests. @module */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { z } from "npm:zod@4";
import type { BehaviorContext } from "./behavior.ts";
import { T3Client, type ToolBackend } from "./client.ts";
import type { HttpRequest, RpcReply, ServerBackend } from "./rpc.ts";
import {
  type Connection,
  ConnectionSchema,
  JsonObject,
  type JsonRecord,
  type ThreadDetail,
  type TimelineItem,
  type WaitResult,
} from "./schemas.ts";
import { ServerConnectionSchema, type ServerContext } from "./server.ts";

/** One recorded tool call, with its arguments as the JSON a server gets. */
const ToolCall = z.object({ tool: z.string(), args: JsonObject });
export type ToolCall = z.output<typeof ToolCall>;

/** A reply, or a function of the call's arguments. */
export type Reply = unknown | ((args: ToolCall["args"]) => unknown);

/** MCP backend that replays replies; the last one for a tool repeats. */
export class FakeBackend implements ToolBackend {
  readonly kind = "mcp";
  readonly calls: ToolCall[] = [];
  closed = 0;

  constructor(private readonly replies: Record<string, Reply[]>) {}

  callTool(tool: string, args: JsonRecord): Promise<unknown> {
    const call = ToolCall.parse({ tool, args });
    this.calls.push(call);
    const queue = this.replies[tool];
    if (!queue?.length) throw new Error(`Unexpected call to ${tool}.`);
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    return Promise.resolve(
      reply instanceof Function ? reply(call.args) : reply,
    );
  }

  close(): Promise<void> {
    this.closed++;
    return Promise.resolve();
  }

  /** Arguments of every call to one tool. */
  argsOf(tool: string): ToolCall["args"][] {
    return this.calls.filter((call) => call.tool === tool)
      .map((call) => call.args);
  }
}

/** Build a method context around a fake backend. */
export function setup(
  replies: Record<string, Reply[]>,
  options: {
    globals?: Partial<Connection> & { threadId?: string };
    stored?: NonNullable<
      Parameters<typeof createModelTestContext>[0]
    >["storedResources"];
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  } = {},
) {
  const { globals = {}, stored, fetch } = options;
  const globalArgs: Connection = {
    ...ConnectionSchema.parse(globals),
    ...globals,
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: stored,
  });
  const backend = new FakeBackend(replies);
  const http = {
    url: "https://t3.example.com/mcp",
    timeoutMs: 1_000,
    maxResponseBytes: 65_536,
    fetch,
  };
  const ctx: BehaviorContext = {
    ...context,
    globalArgs,
    deleteResource: () => Promise.resolve(),
    t3Client: new T3Client(backend, globalArgs.environmentId, http),
  };
  return {
    ctx,
    backend,
    written: () =>
      getWrittenResources().map(({ specName, name, data }) => ({
        specName,
        name,
        data,
      })),
  };
}

/** One recorded request to the environment API. */
export interface ServerCall {
  kind: "call" | "first" | "http";
  target: string;
  payload: object | undefined;
}

/** A canned environment API reply or failure. */
export type ServerReply = RpcReply | Error;

/** Replies of the environment API by RPC tag or path; an `Error` is thrown. */
export type ServerReplies = Record<string, ServerReply>;

/** Build a method context around an environment API that replays replies. */
export function setupServer(
  replies: ServerReplies,
  // Set to act as a repository without a vault for this resource.
  withoutVaultFor?: string,
) {
  const { context, getWrittenResources, getWrittenFiles } =
    createModelTestContext({
      globalArgs: ServerConnectionSchema.parse({
        url: "https://t3.example.com",
        token: "test-token",
      }),
    });
  const calls: ServerCall[] = [];
  const answer = (
    kind: ServerCall["kind"],
    target: string,
    payload: ServerCall["payload"],
  ): Promise<RpcReply> => {
    calls.push({ kind, target, payload });
    if (!(target in replies)) throw new Error(`Unexpected call to ${target}.`);
    const reply = replies[target];
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply);
  };
  const t3Server: ServerBackend = {
    call: (tag, payload) => answer("call", tag, payload),
    first: (tag, payload) => answer("first", tag, payload),
    httpJson: (path, request?: HttpRequest) => answer("http", path, request),
  };
  const write = context.writeResource;
  const ctx: ServerContext = {
    ...context,
    t3Server,
    writeResource: (spec: string, name: string, data: JsonRecord) =>
      spec === withoutVaultFor
        ? Promise.reject(new Error(`No vault for ${JSON.stringify(data)}`))
        : write(spec, name, data),
  };
  return {
    ctx,
    calls,
    /** Text of every stored file, by name. */
    files: () =>
      Object.fromEntries(
        getWrittenFiles().map(({ name, text }) => [name, text]),
      ),
    written: () =>
      getWrittenResources().map(({ specName, name, data }) => ({
        specName,
        name,
        data,
      })),
  };
}

/** A launch reply. */
export const launched = {
  threadId: "thread-1",
  link: "https://app.example.com/thread-1",
  projectId: "project-1",
  runId: "run-1",
  status: "queued",
};

/** A finished wait slice, with overrides. */
export const waited = (extra: Partial<z.input<typeof WaitResult>> = {}) => ({
  threadId: "thread-1",
  runId: "run-1",
  status: "completed",
  timedOut: false,
  ...extra,
});

/** An agent's reply in a thread's timeline. */
export const reply = {
  type: "assistant_message",
  position: 1,
  itemId: "item-1",
  runId: "run-1",
  text: "Done.",
  textTruncated: false,
};

/** A page holding one reply, with thread overrides. */
export const page = (
  thread: Partial<z.input<typeof ThreadDetail>> = {},
  items: z.input<typeof TimelineItem>[] = [reply],
) => ({
  thread: {
    threadId: "thread-1",
    projectId: "project-1",
    title: "Thread",
    status: "running",
    latestRunId: "run-1",
    pendingRequestCount: 0,
    itemCount: 2,
    ...thread,
  },
  items,
  hasMore: false,
  earlierPosition: null,
});
