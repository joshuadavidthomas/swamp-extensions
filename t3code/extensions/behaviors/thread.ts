// SPDX-License-Identifier: MIT
/**
 * Manages one T3 Code thread. The first `start` or `lookup` binds the thread;
 * later methods act only on that thread.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import { type AttachmentFile, uploadFile } from "./_lib/attachments.ts";
import {
  assertRun,
  type BehaviorContext,
  type DataHandle,
  followRun,
  type MethodResult,
  now,
  type RunPolicy,
  withClient,
} from "./_lib/behavior.ts";
import type { T3Client } from "./_lib/client.ts";
import { T3CodeError } from "./_lib/errors.ts";
import {
  type LaunchArgs,
  launchArgs,
  type SendArgs,
  sendArgs,
} from "./_lib/launch.ts";
import {
  type Connection,
  JsonObject,
  type JsonRecord,
  type ModelSelection,
  ModelSelectionSchema,
  PromptVariableSchema,
  ReadResult,
  type RunOutcome,
  RunRecordSchema,
  RUNTIME_MODES,
  ThreadListResult,
  WorkspaceStrategySchema,
} from "./_lib/schemas.ts";

type ThreadContext = BehaviorContext<Connection & { threadId?: string }>;
type Bound = {
  threadId: string;
  runId: string | null;
  link: string | null;
  environmentId: string | null;
};
type WaitArgs = Omit<RunPolicy, "wait"> & {
  runId?: string;
  untilDelegatedWorkSettled?: boolean;
  untilOutput?: boolean;
};
interface ThreadReadArgs {
  view?: "messages" | "activity";
  itemId?: string;
  textOffset?: number;
  afterPosition?: number;
  beforePosition?: number;
  limit?: number;
  runLimit?: number;
  maxCharsPerItem?: number;
}

const STATE = "state";
const PendingList = z.object({ requestIds: z.array(z.string()) });

function assertSame(
  label: string,
  bound: string | null,
  wanted: string | null,
): void {
  if (bound === wanted) return;
  throw new T3CodeError(
    `This instance is bound to ${label} ${bound}, not ${wanted}. Use a separate instance, or run lookup or start with rebind: true.`,
  );
}

async function readBinding(ctx: ThreadContext): Promise<Bound | null> {
  return await ctx.readResource?.(STATE) as Bound | null | undefined ?? null;
}

/** Return the saved thread, refusing settings that point anywhere else. */
async function boundThread(ctx: ThreadContext): Promise<Bound> {
  const state = await readBinding(ctx);
  if (!state) {
    throw new T3CodeError("No thread is bound yet. Run start or lookup first.");
  }
  const { threadId, environmentId } = ctx.globalArgs;
  if (threadId) assertSame("thread", state.threadId, threadId);
  assertSame("environment", state.environmentId, environmentId ?? null);
  return state;
}

function saveState(ctx: ThreadContext, client: T3Client) {
  return (run: RunOutcome): Promise<DataHandle> =>
    ctx.writeResource("state", STATE, {
      ...run,
      output: run.output ?? null,
      environmentId: ctx.globalArgs.environmentId ?? null,
      transport: client.transport,
      updatedAt: now(),
    });
}

function saveAction(
  ctx: ThreadContext,
  action: string,
  threadId: string,
  result: JsonRecord,
): Promise<DataHandle> {
  return ctx.writeResource("action", `action-${action}`, {
    action,
    threadId,
    result,
    updatedAt: now(),
  });
}

/** Read a thread as a state record without waiting for it. */
async function observe(
  client: T3Client,
  threadId: string,
): Promise<RunOutcome> {
  const { thread } = await client.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1 },
    ReadResult,
  );
  return {
    threadId: thread.threadId,
    runId: thread.latestRunId,
    link: thread.link ?? null,
    status: thread.status,
    waitingForAnswer: thread.pendingRequestCount > 0,
    timedOut: false,
    pendingRequestIds: thread.pendingQuestionRequestIds ?? [],
    reply: null,
    error: null,
  };
}

/** Run a tool against the bound thread and record what it returned. */
function act(
  tool: string,
  action: string,
) {
  return <A extends object>(
    args: A,
    ctx: ThreadContext,
  ): Promise<MethodResult> =>
    withClient(ctx, action, async (client) => {
      const { threadId } = await boundThread(ctx);
      const result = await client.call(
        tool,
        { threadId, ...args },
        JsonObject,
      );
      return await saveAction(ctx, action, threadId, result);
    });
}

function start(
  args: LaunchArgs & RunPolicy & { rebind: boolean },
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread start", async (client) => {
    if (ctx.globalArgs.threadId) {
      throw new T3CodeError(
        "threadId names an existing thread. Remove it to start a new one, or run lookup.",
      );
    }
    const existing = await readBinding(ctx);
    if (existing && !args.rebind) {
      assertSame("thread", existing.threadId, "a new thread");
    }
    const { run, handle } = await followRun(
      client,
      "t3_thread_launch",
      await launchArgs(args, ctx),
      args,
      saveState(ctx, client),
    );
    assertRun(run, args);
    return handle;
  });
}

function lookup(
  args: { rebind: boolean },
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread lookup", async (client) => {
    const existing = args.rebind ? null : await readBinding(ctx);
    const wanted = ctx.globalArgs.threadId ?? existing?.threadId;
    if (!wanted) throw new T3CodeError("Set threadId to the thread to bind.");
    const threadId = existing ? (await boundThread(ctx)).threadId : wanted;
    return await saveState(ctx, client)(await observe(client, threadId));
  });
}

function send(
  args: SendArgs & RunPolicy,
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread send", async (client) => {
    const { threadId, link } = await boundThread(ctx);
    const save = saveState(ctx, client);
    const { run, handle } = await followRun(
      client,
      "t3_thread_send",
      await sendArgs(threadId, args, ctx),
      args,
      (run) => save({ ...run, link: run.link ?? link }),
    );
    assertRun(run, args);
    return handle;
  });
}

function wait(args: WaitArgs, ctx: ThreadContext): Promise<MethodResult> {
  return withClient(ctx, "thread wait", async (client) => {
    const { threadId } = await boundThread(ctx);
    const observed = await observe(client, threadId);
    const { runId = observed.runId, waitTimeoutMs, failOnQuestion, ...until } =
      args;
    const run = await client.waitForRun(
      { ...observed, runId, waitingForAnswer: false, pendingRequestIds: [] },
      { ...until, timeoutMs: waitTimeoutMs },
    );
    const handle = await saveState(ctx, client)(run);
    assertRun(run, { wait: true, failOnQuestion });
    return handle;
  });
}

function read(
  args: ThreadReadArgs,
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread read", async (client) => {
    const { threadId } = await boundThread(ctx);
    const { thread, items, hasMore, earlierPosition } = await client.call(
      "t3_thread_read",
      { threadId, ...args },
      ReadResult,
    );
    return await ctx.writeResource("messages", "messages", {
      threadId,
      title: thread.title,
      status: thread.status,
      items,
      earlierPosition: earlierPosition ?? null,
      truncated: hasMore ||
        (earlierPosition !== null && earlierPosition !== undefined),
      updatedAt: now(),
    });
  });
}

function attach(
  args: { files: AttachmentFile[]; message?: string },
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "attach", async (client) => {
    const { threadId } = await boundThread(ctx);
    const attachments = [];
    for (const file of args.files) {
      attachments.push(await uploadFile(client, file, ctx.repoDir));
    }
    const result = await client.call(
      "t3_thread_send_attachments",
      { threadId, message: args.message, attachments },
      JsonObject,
    );
    return await saveAction(ctx, "attach", threadId, result);
  });
}

function configure(
  args: { modelSelection?: ModelSelection },
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "configure", async (client) => {
    const { threadId } = await boundThread(ctx);
    const call = (extra: { modelSelection?: ModelSelection }) =>
      client.call("t3_thread_configure", { threadId, ...extra }, JsonObject);
    if (args.modelSelection) await call(args);
    return await saveAction(ctx, "configure", threadId, await call({}));
  });
}

interface HandoffArgs {
  destinationEnvironmentId?: string;
  destinationProjectId?: string;
  continuationPrompt?: string;
}

function handoff(args: HandoffArgs, ctx: ThreadContext): Promise<MethodResult> {
  return withClient(ctx, "handoff", async (client) => {
    const { threadId } = await boundThread(ctx);
    // The tool moves whichever thread owns the token, so check that first.
    const { currentThreadId } = await client.call(
      "t3_thread_list",
      { allProjects: true, limit: 1 },
      ThreadListResult,
    );
    if (currentThreadId !== threadId) {
      throw new T3CodeError(
        `T3 Code can only move the thread that owns the token. This token belongs to ${
          currentThreadId ?? "a client outside any thread"
        }, not ${threadId}.`,
      );
    }
    const result = await client.call("t3_thread_handoff", {
      environmentId: args.destinationEnvironmentId,
      projectId: args.destinationProjectId,
      continuationPrompt: args.continuationPrompt,
    }, JsonObject);
    return await saveAction(ctx, "handoff", threadId, result);
  });
}

/** Use the given request, or the only open one. */
async function selectRequest(
  client: T3Client,
  threadId: string,
  requestId?: string,
): Promise<string> {
  if (requestId) return requestId;
  const { requestIds } = await client.call(
    "t3_pending_request",
    { action: "list", threadId },
    PendingList,
  );
  if (requestIds.length === 1) return requestIds[0];
  throw new T3CodeError(
    `Thread ${threadId} has ${requestIds.length} open questions. Set requestId to choose one.`,
  );
}

function answerPending(
  args: { requestId?: string; answers?: object },
  ctx: ThreadContext,
): Promise<MethodResult> {
  return withClient(ctx, "answerPending", async (client) => {
    const { threadId } = await boundThread(ctx);
    const requestId = await selectRequest(client, threadId, args.requestId);
    const result = await client.call("t3_pending_request", {
      action: args.answers ? "respond" : "read",
      threadId,
      requestId,
      answers: args.answers,
    }, JsonObject);
    return await saveAction(ctx, "answerPending", threadId, {
      ...result,
      requestId,
      answered: args.answers !== undefined,
    });
  });
}

/** Manages one T3 Code thread and refuses to act on any other. */
export const behavior = {
  type: "@josh/t3code/thread",
  version: "2026.12.15.1",
  reports: ["@josh/t3code-summary"],
  globalArguments: z.object({
    transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
      "auto uses MCP when url is set and the local t3 command otherwise.",
    ),
    url: z.url({ protocol: /^https?$/ }).optional().describe(
      "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .optional().describe("MCP bearer token; use a vault reference."),
    environmentId: z.string().min(1).optional().describe(
      "Linked environment to act in. MCP only.",
    ),
    modeLimit: z.string().regex(
      /^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/,
    ).optional().describe(
      "Narrow this client's permissions, such as auto/default. MCP only.",
    ),
    t3Bin: z.string().min(1).optional().describe("Path to the t3 command."),
    baseDir: z.string().min(1).optional().describe(
      "T3 Code data directory for the local t3 command.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request or command, not for a whole wait."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216),
    threadId: z.string().min(1).optional().describe(
      "Existing thread for lookup to bind.",
    ),
  }),
  resources: {
    state: {
      description: "The bound thread and its latest observed run",
      schema: z.object({
        environmentId: z.string().nullable(),
        ...RunRecordSchema.shape,
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    messages: {
      description: "One page of the thread's timeline",
      schema: z.object({
        threadId: z.string(),
        title: z.string(),
        status: z.string(),
        items: ReadResult.shape.items,
        earlierPosition: z.number().nullable(),
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    action: {
      description: "What T3 Code returned for the latest use of one method",
      schema: z.object({
        action: z.string(),
        threadId: z.string(),
        result: JsonObject,
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    start: {
      description: "Start a thread, bind it, and record its first run",
      kind: "create",
      arguments: z.object({
        prompt: z.string().optional().describe("Message template."),
        promptFile: z.string().min(1).optional().describe(
          "Template file, relative to the Swamp repository. Use instead of prompt.",
        ),
        variables: z.record(
          z.string(),
          PromptVariableSchema,
        ).optional().describe("Values for {{name}} placeholders."),
        files: z.array(z.string().min(1)).optional().describe(
          "Text files to include in the message.",
        ),
        extraNotes: z.string().optional(),
        projectId: z.string().min(1).optional().describe(
          "Project id. The local t3 command also accepts a folder.",
        ),
        scratch: z.boolean().optional().describe(
          "Start in a new scratch folder instead of a project.",
        ),
        title: z.string().min(1).max(512).optional().describe(
          "Thread title. Defaults to the first line of the message.",
        ),
        generateTitle: z.boolean().optional(),
        modelSelection: z.strictObject(ModelSelectionSchema.shape).optional(),
        runtimeMode: z.enum(RUNTIME_MODES).optional(),
        interactionMode: z.enum(["default", "plan"]).optional(),
        workspaceStrategy: z.discriminatedUnion(
          "type",
          WorkspaceStrategySchema.options,
        ).optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema for data the agent must return.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
        wait: z.boolean().default(true),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
        rebind: z.boolean().default(false).describe(
          "Replace the thread this instance is bound to.",
        ),
      }),
      execute: start,
    },
    lookup: {
      description: "Bind an existing thread or refresh the bound one",
      kind: "action",
      arguments: z.object({
        rebind: z.boolean().default(false).describe(
          "Replace the thread this instance is bound to.",
        ),
      }),
      execute: lookup,
    },
    send: {
      description: "Send a message to the bound thread",
      kind: "action",
      arguments: z.object({
        prompt: z.string().optional().describe("Message template."),
        promptFile: z.string().min(1).optional().describe(
          "Template file, relative to the Swamp repository. Use instead of prompt.",
        ),
        variables: z.record(
          z.string(),
          PromptVariableSchema,
        ).optional().describe("Values for {{name}} placeholders."),
        files: z.array(z.string().min(1)).optional().describe(
          "Text files to include in the message.",
        ),
        extraNotes: z.string().optional(),
        mode: z.enum(["auto", "queue", "steer", "restart"]).optional(),
        freshContext: z.boolean().optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema for data the agent must return.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
        wait: z.boolean().default(true),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
      }),
      execute: send,
    },
    attach: {
      description: "Upload local files and send them as a message",
      kind: "action",
      arguments: z.object({
        files: z.array(z.strictObject({
          path: z.string().min(1),
          name: z.string().min(1).max(255).optional(),
          mimeType: z.string().min(1).max(100).optional(),
        })).min(1).max(8),
        message: z.string().max(120_000).optional(),
      }),
      execute: attach,
    },
    wait: {
      description: "Wait for a run to end or need an answer",
      kind: "action",
      arguments: z.object({
        runId: z.string().min(1).optional().describe("Defaults to the latest."),
        untilDelegatedWorkSettled: z.boolean().optional(),
        untilOutput: z.boolean().optional(),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
      }),
      execute: wait,
    },
    read: {
      description: "Record a page of messages or activity",
      kind: "read",
      arguments: z.object({
        view: z.enum(["messages", "activity"]).optional(),
        itemId: z.string().min(1).optional(),
        textOffset: z.number().int().min(0).optional(),
        afterPosition: z.number().int().min(-1).optional(),
        beforePosition: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        runLimit: z.number().int().min(1).max(50).optional(),
        maxCharsPerItem: z.number().int().min(1).max(20_000).optional(),
      }),
      execute: read,
    },
    configure: {
      description: "Set the model if given, then record the settings",
      kind: "update",
      arguments: z.object({
        modelSelection: z.strictObject(ModelSelectionSchema.shape).optional(),
      }),
      execute: configure,
    },
    interrupt: {
      description: "Interrupt the running turn",
      kind: "action",
      arguments: z.object({
        runId: z.string().min(1).optional(),
        reason: z.string().max(2_000).optional(),
        stop: z.boolean().optional().describe(
          "Also hold queued messages and stop delegated tasks.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
      }),
      execute: act("t3_thread_interrupt", "interrupt"),
    },
    forceStop: {
      description: "Force stop a run that ignored interrupt",
      kind: "action",
      arguments: z.object({
        runId: z.string().min(1),
      }),
      execute: act("t3_thread_force_stop", "forceStop"),
    },
    organize: {
      description: "Pin, snooze, settle, archive, or mark unread",
      kind: "update",
      arguments: z.object({
        action: z.enum([
          "pin",
          "unpin",
          "snooze",
          "unsnooze",
          "settle",
          "unsettle",
          "archive",
          "unarchive",
          "mark_unread",
        ]),
        snoozedUntil: z.iso.datetime().optional(),
      }),
      execute: act("t3_thread_organize", "organize"),
    },
    handoff: {
      description: "Ask to move the thread to another environment",
      kind: "action",
      arguments: z.object({
        destinationEnvironmentId: z.string().min(1).optional(),
        destinationProjectId: z.string().min(1).optional(),
        continuationPrompt: z.string().min(1).max(120_000).optional(),
      }),
      execute: handoff,
    },
    answerPending: {
      description: "Read an open question, or answer it when answers are given",
      kind: "action",
      arguments: z.object({
        requestId: z.string().min(1).optional().describe(
          "Needed when several questions are open.",
        ),
        answers: z.record(z.string(), z.unknown()).optional().describe(
          "Answers by question id.",
        ),
      }),
      execute: answerPending,
    },
    queue: {
      description: "List, read, or change queued messages",
      kind: "action",
      arguments: z.object({
        action: z.enum([
          "list",
          "read",
          "edit",
          "cancel",
          "reorder",
          "promote_to_steer",
        ]),
        queuedRunId: z.string().min(1).optional(),
        text: z.string().max(100_000).optional(),
        beforeRunId: z.string().min(1).nullable().optional(),
        targetRunId: z.string().min(1).optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: act("t3_queue", "queue"),
    },
  },
};
rejectUnknownArguments(behavior);
