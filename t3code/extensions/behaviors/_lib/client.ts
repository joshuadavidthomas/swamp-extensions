// SPDX-License-Identifier: MIT
/** One client for T3 Code over MCP or the local `t3` command. @module */
import type { z } from "npm:zod@4";
import type { CliRunner } from "./cli.ts";
import { CliBackend } from "./cli_tools.ts";
import { T3AuthError, T3CodeError, T3TransportError } from "./errors.ts";
import type { LaunchRequest, SendRequest } from "./launch.ts";
import {
  type Fetch,
  type HttpOptions,
  McpClient,
  postToServer,
} from "./mcp.ts";
import { parseReply } from "./reply.ts";
import {
  CliWaitResult,
  type Connection,
  type JsonRecord,
  type JsonValue,
  LaunchResult,
  ReadResult,
  type RunOutcome,
  SendResult,
  WaitResult,
} from "./schemas.ts";

/** Status recorded while a run needs a person. */
export const WAITING_FOR_ANSWER = "waiting_for_answer";

const MAX_SLICE_MS = 30_000;
const MAX_TEXT_CHARS = 20_000;

/** Tools whose `environmentId` selects the environment to act in. */
export const ENVIRONMENT_TOOLS: ReadonlySet<string> = new Set([
  "delete_scheduled_task",
  "link_pull_request",
  "link_pull_requests",
  "list_scheduled_tasks",
  "list_thread_pull_requests",
  "orchestrator_capabilities",
  "read_pull_request_guide",
  "run_scheduled_task_now",
  "schedule_task",
  "t3_environment_preferences_update",
  "t3_environment_read",
  "t3_mcp_server_update",
  "t3_mcp_servers_read",
  "t3_pending_request",
  "t3_project_clone",
  "t3_project_create",
  "t3_project_delete",
  "t3_project_list",
  "t3_project_read",
  "t3_project_update",
  "t3_queue",
  "t3_thread_configure",
  "t3_thread_force_stop",
  "t3_thread_interrupt",
  "t3_thread_launch",
  "t3_thread_list",
  "t3_thread_organize",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_send",
  "t3_thread_wait",
  "t3_worktree_list",
  "unlink_pull_request",
  "unlink_pull_requests",
  "unwatch_pull_request",
  "watch_pull_request",
  "write_pull_request_guides",
]);

/** Executes tool calls for the client. */
export interface ToolBackend {
  kind: "mcp" | "cli";
  callTool(tool: string, args: JsonRecord): Promise<unknown>;
  /** Set when results with an `outputSchema` need one blocking command. */
  callAndWait?(
    tool: string,
    args: JsonRecord,
    timeoutMs: number,
  ): Promise<unknown>;
  close(): Promise<void>;
}

/** How long to wait for a run, and what else must finish first. */
export interface WaitOptions {
  timeoutMs: number;
  untilDelegatedWorkSettled?: boolean;
  untilOutput?: boolean;
}

/** Host resources and test seams for a client. */
export interface ClientHost {
  signal?: AbortSignal;
  cwd?: string;
  fetch?: Fetch;
  runCli?: CliRunner;
}

function outcome(
  known: Partial<RunOutcome> & Pick<RunOutcome, "threadId">,
): RunOutcome {
  return {
    runId: null,
    link: null,
    status: "idle",
    waitingForAnswer: false,
    timedOut: false,
    pendingRequestIds: [],
    reply: null,
    error: null,
    ...known,
  };
}

function waiting(
  run: RunOutcome,
  pendingRequestIds: string[] = [],
): RunOutcome {
  return {
    ...run,
    status: WAITING_FOR_ANSWER,
    waitingForAnswer: true,
    pendingRequestIds,
  };
}

/** Calls T3 Code tools and follows thread runs to an outcome. */
export class T3Client {
  constructor(
    private readonly backend: ToolBackend,
    private readonly environmentId?: string,
    private readonly http?: HttpOptions,
  ) {}

  /** Transport in use. */
  get transport(): "mcp" | "cli" {
    return this.backend.kind;
  }

  /** Call a tool and validate the fields this extension uses. */
  async call<S extends z.ZodType, A extends object>(
    tool: string,
    args: A,
    schema: S,
  ): Promise<z.output<S>> {
    const raw = await this.backend.callTool(tool, this.#target(tool, args));
    const parsed = parseReply(schema, raw as JsonValue);
    if (parsed.success) return parsed.data;
    throw new T3TransportError(
      `${tool} returned an unexpected result: ${parsed.error.message}`,
    );
  }

  /** POST to a pre-authorized server path, such as an upload or webhook. */
  async post(
    path: string,
    init: Pick<RequestInit, "body" | "headers">,
  ): Promise<string> {
    if (!this.http) throw new T3CodeError("Set url to reach the server.");
    return await postToServer(this.http, path, init);
  }

  /** Start a thread. */
  async launch(args: LaunchRequest): Promise<RunOutcome> {
    const { threadId, runId, link = null, status } = await this.call(
      "t3_thread_launch",
      args,
      LaunchResult,
    );
    return outcome({ threadId, runId, link, status: status ?? "started" });
  }

  /** Send a message to a thread. */
  async send(args: SendRequest): Promise<RunOutcome> {
    const { threadId, runId = null, link = null, status, delivery } = await this
      .call("t3_thread_send", args, SendResult);
    return outcome({
      threadId,
      runId,
      link,
      status: status ?? delivery ?? "sent",
    });
  }

  /**
   * Run a message to its outcome in one blocking command, when the transport
   * can return structured output no other way.
   */
  async sendBlocking(
    tool: "t3_thread_launch" | "t3_thread_send",
    args: LaunchRequest | SendRequest,
    { timeoutMs }: WaitOptions,
  ): Promise<RunOutcome | undefined> {
    if (!args.outputSchema || !this.backend.callAndWait) return undefined;
    const raw = await this.backend.callAndWait(
      tool,
      this.#target(tool, args),
      timeoutMs,
    );
    const run = outcome(CliWaitResult.parse(raw));
    return run.status === "waiting" ? waiting(run) : run;
  }

  /** Wait in short slices until the run ends, needs an answer, or times out. */
  async waitForRun(run: RunOutcome, wait: WaitOptions): Promise<RunOutcome> {
    const deadline = Date.now() + wait.timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...run, timedOut: true };
      const slice = await this.#waitSlice(run, remaining, wait);
      if (!slice.timedOut) return await this.#settled(run, slice);
      run = { ...run, status: slice.status };
      const pending = await this.#pendingRequests(run.threadId);
      if (!pending) continue;
      // The run may have ended meanwhile, leaving the request to a later one.
      const recheck = await this.#waitSlice(run, 1, wait);
      return recheck.timedOut
        ? waiting(run, pending)
        : await this.#settled(run, recheck);
    }
  }

  /** Read the last text of one type a run produced, following long text. */
  async readRunText(
    threadId: string,
    runId: string | null,
    type: "assistant_message" | "error",
  ): Promise<string | null> {
    const item = await this.#findRunItem(threadId, runId, type);
    if (!item) return null;
    let text = item.text ?? "";
    let offset = item.textTruncated ? item.nextTextOffset : null;
    while (offset) {
      const page = await this.#readMore(threadId, item.itemId, offset);
      text += page?.text ?? "";
      offset = page?.textTruncated ? page.nextTextOffset : null;
    }
    return text;
  }

  /** Release the connection. */
  close(): Promise<void> {
    return this.backend.close();
  }

  async #findRunItem(
    threadId: string,
    runId: string | null,
    type: "assistant_message" | "error",
  ) {
    const view = type === "error" && this.http ? "activity" : "messages";
    let beforePosition: number | undefined;
    for (let page = 0; page < MAX_REPLY_PAGES; page++) {
      const read = await this.call("t3_thread_read", {
        threadId,
        view,
        limit: 100,
        runLimit: 1,
        maxCharsPerItem: MAX_TEXT_CHARS,
        beforePosition,
      }, ReadResult);
      const match = pickRunItem(read.items, runId, type);
      if (match) return match;
      if (read.earlierPosition === null || read.earlierPosition === undefined) {
        return undefined;
      }
      beforePosition = read.earlierPosition;
    }
    return undefined;
  }

  async #readMore(threadId: string, itemId: string, textOffset: number) {
    const { items } = await this.call("t3_thread_read", {
      threadId,
      itemId,
      textOffset,
      runLimit: 1,
      maxCharsPerItem: MAX_TEXT_CHARS,
    }, ReadResult);
    return items.find((item) => item.itemId === itemId);
  }

  #waitSlice(
    { threadId, runId }: RunOutcome,
    remaining: number,
    { timeoutMs: _total, ...until }: WaitOptions,
  ): Promise<z.output<typeof WaitResult>> {
    const requestLimit = (this.http?.timeoutMs ?? Infinity) / 2;
    return this.call("t3_thread_wait", {
      threadId,
      runId: runId || undefined,
      ...until,
      timeoutMs: Math.ceil(Math.min(remaining, MAX_SLICE_MS, requestLimit)),
    }, WaitResult);
  }

  /** Ids of the questions blocking a thread, or undefined when none do. */
  async #pendingRequests(threadId: string): Promise<string[] | undefined> {
    const { thread } = await this.call(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1 },
      ReadResult,
    );
    return thread.pendingRequestCount > 0
      ? thread.pendingQuestionRequestIds ?? []
      : undefined;
  }

  async #settled(
    run: RunOutcome,
    slice: z.output<typeof WaitResult>,
  ): Promise<RunOutcome> {
    const { runId, status } = slice.resultRun ?? slice;
    const ended = { ...run, runId, status, output: slice.output };
    if (status === "waiting") return waiting(ended);
    if (status === "idle") return ended;
    if (status === "completed") {
      const type = "assistant_message";
      return {
        ...ended,
        reply: await this.readRunText(run.threadId, runId, type),
      };
    }
    return {
      ...ended,
      error: await this.readRunText(run.threadId, runId, "error"),
    };
  }

  /** Address the configured environment, or refuse rather than act here. */
  #target<A extends object>(tool: string, args: A): JsonRecord {
    const defined: JsonRecord = {};
    for (const [key, value] of Object.entries(args)) {
      if (value !== undefined) defined[key] = value;
    }
    if (!this.environmentId) return defined;
    if (!ENVIRONMENT_TOOLS.has(tool)) {
      throw new T3CodeError(
        `${tool} cannot act in a linked environment. Connect to that environment directly.`,
      );
    }
    defined.environmentId = this.environmentId;
    return defined;
  }
}

const MAX_REPLY_PAGES = 20;
const WITHDRAWN_ITEM_STATUSES = new Set(["cancelled", "rolled_back"]);

function pickRunItem(
  items: z.output<typeof ReadResult>["items"],
  runId: string | null,
  type: "assistant_message" | "error",
) {
  return items
    .filter((item) =>
      item.runId === runId &&
      item.type === type &&
      (!item.status || !WITHDRAWN_ITEM_STATUSES.has(item.status))
    )
    .sort((left, right) => left.position - right.position)
    .at(-1);
}

function selectBackend(
  { transport, url, token, modeLimit, t3Bin, baseDir, ...limits }: Connection,
  { fetch, signal, cwd, runCli }: ClientHost,
): ToolBackend {
  const autoTransport = url ? "mcp" : "cli";
  const chosen = transport === "auto" ? autoTransport : transport;
  if (chosen === "cli") {
    if (modeLimit) {
      throw new T3CodeError(
        "The local t3 command cannot apply modeLimit. Connect over MCP to cap permissions.",
      );
    }
    return new CliBackend({
      ...limits,
      t3Bin,
      baseDir,
      cwd,
      signal,
      run: runCli,
    });
  }
  if (!url) throw new T3CodeError("Set url to use the mcp transport.");
  if (!token) {
    throw new T3AuthError("Set token to a vault reference to use MCP.");
  }
  return new McpClient({ ...limits, url, token, modeLimit, fetch, signal });
}

/** Build a client from a behavior's global arguments. */
export function createClient(
  connection: Connection,
  host: ClientHost = {},
): T3Client {
  const { url, timeoutMs, maxResponseBytes, environmentId } = connection;
  const { fetch, signal } = host;
  const http = url
    ? { url, timeoutMs, maxResponseBytes, fetch, signal }
    : undefined;
  return new T3Client(selectBackend(connection, host), environmentId, http);
}
