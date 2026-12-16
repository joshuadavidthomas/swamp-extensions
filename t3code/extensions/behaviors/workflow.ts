// SPDX-License-Identifier: MIT
/**
 * Starts, inspects, and steers durable T3 Code workflow runs.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  type DataHandle,
  type MethodResult,
  now,
  withClient,
} from "./_lib/behavior.ts";
import type { T3Client } from "./_lib/client.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { slugify, taggedSlug } from "./_lib/prompts.ts";
import { JsonObject, type JsonRecord } from "./_lib/schemas.ts";
import { storeSecret } from "./_lib/server.ts";

/** A value, and where it goes: a run's wait, or a workflow's channel. */
interface SignalArgs {
  value?: unknown;
  runId?: string;
  wait?: string;
  workflow?: string;
  channel?: string;
}

const TOOL = "t3_workflow";

const Run = z.object({
  runId: z.string(),
  workflow: z.string(),
  version: z.number(),
  title: z.string(),
  status: z.string(),
  detail: z.string().nullable(),
  result: z.unknown(),
  parentRunId: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().nullable(),
});
const RunResult = z.object({
  run: Run,
  steps: z.array(JsonObject),
  withdrawal: z.enum(["withdrawn", "not_open"]).optional(),
});
const RunsResult = z.object({
  runs: z.array(Run),
  more: z.boolean().optional(),
});
const QuestionsResult = z.object({
  questions: z.array(z.object({
    runId: z.string(),
    name: z.string(),
    request: z.unknown(),
    kind: z.string().optional(),
    askedAt: z.string(),
  })),
});
const HooksResult = z.object({
  hooks: z.array(z.object({
    workflow: z.string(),
    name: z.string(),
    path: z.string(),
  })),
});
const StoreResult = z.object({
  entries: z.array(z.object({ key: z.string(), value: z.unknown() })),
});
const SignalResult = z.object({
  delivery: z.enum(["delivered", "buffered"]),
  alreadyDelivered: z.boolean().optional(),
});
const HookReply = z.object({ runId: z.string() });

/** Arguments of methods that act on one run. */
const RunTarget = z.object({ runId: z.string().min(1) });

/** Call one workflow action and store a record built from its result. */
function perform<S extends z.ZodType, A extends object>(
  action: string,
  schema: S,
  store: (
    ctx: BehaviorContext,
    result: z.output<S>,
    args: A,
  ) => Promise<DataHandle | DataHandle[]>,
) {
  return (args: A, ctx: BehaviorContext): Promise<MethodResult> =>
    withClient(ctx, `workflow ${action}`, async (client) => {
      const result = await client.call(TOOL, { action, ...args }, schema);
      return await store(ctx, result, args);
    });
}

function storeRun(
  ctx: BehaviorContext,
  { run, steps, withdrawal }: z.output<typeof RunResult>,
): Promise<DataHandle> {
  const record: JsonRecord = {
    ...run,
    result: run.result ?? null,
    steps,
  };
  if (withdrawal) record.withdrawal = withdrawal;
  return ctx.writeResource("run", `run-${slugify(run.runId)}`, record);
}

/** Store a listing under one name, stamped with when it was read. */
function storeListing(name: string) {
  return (ctx: BehaviorContext, result: JsonRecord): Promise<DataHandle> =>
    ctx.writeResource(name, name, { ...result, updatedAt: now() });
}

function storeRuns(
  ctx: BehaviorContext,
  { runs, more = false }: z.output<typeof RunsResult>,
): Promise<DataHandle> {
  return storeListing("runs")(ctx, { runs, truncated: more });
}

const hookTarget = (workflow: string, name: string): string =>
  taggedSlug(`${workflow}-${name}`, JSON.stringify([workflow, name]));

/** Store each path as its own secret, then list the hooks without them. */
async function storeHooks(
  ctx: BehaviorContext,
  { hooks }: z.output<typeof HooksResult>,
): Promise<DataHandle[]> {
  const handles: DataHandle[] = [];
  const listed: object[] = [];
  for (const { workflow, name, path } of hooks) {
    const record = `hook-${hookTarget(workflow, name)}`;
    handles.push(
      await storeSecret(
        ctx,
        "hook",
        record,
        { workflow, name, path, updatedAt: now() },
        `The path of hook ${name} of workflow ${workflow} could not be stored.`,
      ),
    );
    listed.push({ workflow, name, record });
  }
  return [...handles, await storeListing("hooks")(ctx, { hooks: listed })];
}

function storeSignal(
  ctx: BehaviorContext,
  { delivery, alreadyDelivered = false }: z.output<typeof SignalResult>,
  { runId, wait, workflow, channel }: SignalArgs,
): Promise<DataHandle> {
  const target = `${runId ?? workflow}-${wait ?? channel}`;
  return ctx.writeResource("signal", `signal-${slugify(target)}`, {
    runId: runId ?? null,
    wait: wait ?? null,
    workflow: workflow ?? null,
    channel: channel ?? null,
    delivery,
    alreadyDelivered,
    updatedAt: now(),
  });
}

function storeChange(deleted: boolean) {
  return (
    ctx: BehaviorContext,
    _result: JsonRecord,
    { key, value = null }: { key: string; value?: unknown },
  ): Promise<DataHandle> =>
    ctx.writeResource("entry", `entry-${slugify(key)}`, {
      key,
      value,
      deleted,
      updatedAt: now(),
    });
}

async function signal(
  args: SignalArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const byRun = Boolean(args.runId && args.wait);
  const byChannel = Boolean(args.workflow && args.channel);
  const given = [args.runId, args.wait, args.workflow, args.channel]
    .filter(Boolean).length;
  if (byRun === byChannel || given !== 2) {
    throw new T3CodeError(
      "Address a signal with runId and wait, or with workflow and channel.",
    );
  }
  return await perform("signal", SignalResult, storeSignal)(args, ctx);
}

async function findHook(
  client: T3Client,
  workflow: string,
  hook?: string,
): Promise<{ name: string; path: string }> {
  const { hooks } = await client.call(TOOL, { action: "hooks" }, HooksResult);
  const matches = hooks.filter((item) =>
    item.workflow === workflow && (!hook || item.name === hook)
  );
  if (matches.length === 1) return matches[0];
  throw new T3CodeError(
    matches.length
      ? `Workflow ${workflow} has several hooks. Set hook to one of: ${
        matches.map(({ name }) => name).join(", ")
      }.`
      : `Workflow ${workflow} has no hook${hook ? ` named ${hook}` : ""}.`,
  );
}

function triggerHook(
  args: {
    workflow: string;
    hook?: string;
    payload: unknown;
    headers: Record<string, string>;
  },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  return withClient(ctx, "workflow hook", async (client) => {
    const { name, path } = await findHook(client, args.workflow, args.hook);
    const reply = await client.post(path, {
      body: JSON.stringify(args.payload),
      headers: { "content-type": "application/json", ...args.headers },
    });
    const { runId } = HookReply.parse(JSON.parse(reply));
    const target = hookTarget(args.workflow, name);
    return await ctx.writeResource("trigger", `trigger-${target}`, {
      workflow: args.workflow,
      hook: name,
      runId,
      updatedAt: now(),
    });
  });
}

/** Starts, inspects, and steers durable T3 Code workflow runs. */
export const behavior = {
  type: "@josh/t3code/workflow",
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
  }),
  resources: {
    run: {
      description: "One workflow run and its steps",
      schema: Run.extend({
        steps: RunResult.shape.steps,
        withdrawal: RunResult.shape.withdrawal,
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    runs: {
      description: "One page of workflow runs, newest first",
      schema: z.object({
        runs: RunsResult.shape.runs,
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    questions: {
      description: "Questions runs are waiting on a person to answer",
      schema: QuestionsResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    hook: {
      description: "One webhook that starts runs; its path is a secret",
      schema: z.object({
        workflow: z.string(),
        name: z.string(),
        path: z.string().min(1).meta({ sensitive: true }),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    hooks: {
      description: "Webhooks that start runs, without their paths",
      schema: z.object({
        hooks: z.array(z.object({
          workflow: z.string(),
          name: z.string(),
          record: z.string().describe("The hook record that holds the path."),
        })),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    entries: {
      description: "Values workflows keep between runs",
      schema: StoreResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    entry: {
      description: "The latest change made to one stored value",
      schema: z.object({
        key: z.string(),
        value: z.unknown(),
        deleted: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    signal: {
      description: "How T3 Code delivered the latest signal to one wait",
      schema: z.object({
        runId: z.string().nullable(),
        wait: z.string().nullable(),
        workflow: z.string().nullable(),
        channel: z.string().nullable(),
        delivery: SignalResult.shape.delivery,
        alreadyDelivered: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    trigger: {
      description: "The run started by the latest request to one webhook",
      schema: z.object({
        workflow: z.string(),
        hook: z.string(),
        runId: z.string(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    start: {
      description: "Start a run; the same idempotencyKey returns the same run",
      kind: "create",
      arguments: z.object({
        workflow: z.string().min(1),
        input: z.unknown().optional(),
        idempotencyKey: z.string().min(1),
      }),
      execute: perform("start", RunResult, storeRun),
    },
    list: {
      description: "List runs, one page at a time",
      kind: "list",
      arguments: z.object({
        status: z.enum([
          "running",
          "waiting",
          "paused",
          "completed",
          "stopped",
          "skipped",
          "cancelled",
        ]).optional(),
        tag: z.string().min(1).optional(),
        subject: z.string().min(1).optional(),
        before: z.string().min(1).optional().describe(
          "The last run id of the previous page.",
        ),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      execute: perform("list", RunsResult, storeRuns),
    },
    read: {
      description: "Record a run and its steps",
      kind: "read",
      arguments: RunTarget,
      execute: perform("read", RunResult, storeRun),
    },
    questions: {
      description: "List questions waiting for a person",
      kind: "list",
      arguments: z.object({
        kind: z.string().min(1).optional(),
      }),
      execute: perform("questions", QuestionsResult, storeListing("questions")),
    },
    signal: {
      description: "Wake a waiting run or answer its question",
      kind: "action",
      arguments: z.object({
        value: z.unknown().describe(
          "A question takes {choice, reason?}.",
        ),
        runId: z.string().min(1).optional(),
        wait: z.string().min(1).optional(),
        workflow: z.string().min(1).optional(),
        channel: z.string().min(1).optional(),
        signalId: z.string().min(1).optional().describe(
          "Reuse it to retry the same signal.",
        ),
      }),
      execute: signal,
    },
    withdraw: {
      description: "End an open question unanswered",
      kind: "action",
      arguments: z.object({
        runId: z.string().min(1),
        wait: z.string().min(1),
        reason: z.string().optional(),
      }),
      execute: perform("withdraw", RunResult, storeRun),
    },
    resume: {
      description: "Retry the failed step of a paused run",
      kind: "action",
      arguments: RunTarget,
      execute: perform("resume", RunResult, storeRun),
    },
    cancel: {
      description: "Cancel a run",
      kind: "action",
      arguments: z.object({
        runId: z.string().min(1),
        reason: z.string().optional(),
      }),
      execute: perform("cancel", RunResult, storeRun),
    },
    hooks: {
      description: "Record webhook paths, storing each path in a vault",
      kind: "action",
      arguments: z.object({}),
      execute: perform("hooks", HooksResult, storeHooks),
    },
    storeList: {
      description: "List stored values",
      kind: "list",
      arguments: z.object({
        key: z.string().min(1).optional().describe("Key prefix."),
      }),
      execute: perform("store", StoreResult, storeListing("entries")),
    },
    storeSet: {
      description: "Set a stored value",
      kind: "update",
      arguments: z.object({
        key: z.string().min(1),
        value: z.unknown(),
      }),
      execute: perform("store_set", JsonObject, storeChange(false)),
    },
    storeDelete: {
      description: "Delete a stored value",
      kind: "action",
      arguments: z.object({
        key: z.string().min(1),
      }),
      execute: perform("store_delete", JsonObject, storeChange(true)),
    },
    triggerHook: {
      description: "Start a run through its webhook",
      kind: "action",
      arguments: z.object({
        workflow: z.string().min(1),
        hook: z.string().min(1).optional().describe(
          "Needed when the workflow has several hooks.",
        ),
        payload: z.unknown().default({}),
        headers: z.record(z.string(), z.string()).meta({ sensitive: true })
          .default({}),
      }),
      execute: triggerHook,
    },
  },
};
rejectUnknownArguments(behavior);
