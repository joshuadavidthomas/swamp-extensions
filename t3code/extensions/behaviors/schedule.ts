// SPDX-License-Identifier: MIT
/**
 * Schedules T3 Code agent runs by interval, time of day, date, or webhook.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type BehaviorContext,
  callAndStore,
  type DataHandle,
  type MethodResult,
  now,
} from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { slugify } from "./_lib/prompts.ts";
import { JsonObject } from "./_lib/schemas.ts";

type Args = Record<string, unknown>;

// Fields are listed so that nothing T3 Code adds, such as a signing secret, is
// stored by accident.
const Schedule = z.object({
  type: z.string(),
  everyMs: z.number().optional(),
  timeOfDay: z.string().optional(),
  weekdays: z.array(z.number()).optional(),
  runAt: z.string().optional(),
  signature: z.object({
    header: z.string(),
    encoding: z.string(),
    prefix: z.string(),
  }).nullish(),
  maxDeliveryAgeMinutes: z.number().nullish(),
  dedupe: JsonObject.optional(),
  filters: z.array(JsonObject).optional(),
});
const Task = z.object({
  scheduledTaskId: z.string(),
  title: z.string(),
  prompt: z.string().optional(),
  enabled: z.boolean(),
  projectId: z.string(),
  boundThreadId: z.string().nullable(),
  freshSession: z.boolean(),
  sendMode: z.string().optional(),
  schedule: Schedule,
  nextRunAt: z.string().nullable(),
  lastRunStatus: z.string(),
  lastRunQueued: z.boolean().optional(),
  webhookSignature: z.string().optional(),
  blockedByPolicy: z.string().optional(),
});
const SaveResult = Task.extend({ webhookUrl: z.string().optional() });
const ListResult = z.object({ tasks: z.array(Task) });
const DeleteResult = z.object({
  scheduledTaskId: z.string(),
  deleted: z.boolean(),
});
const RunResult = z.object({
  taskId: z.string(),
  threadId: z.string().nullable(),
  link: z.string().nullable().default(null),
  lastRunStatus: z.string(),
  lastRunQueued: z.boolean().default(false),
  lastRunError: z.string().nullable(),
  runCount: z.number(),
  nextRunAt: z.string().nullable(),
});

const recordName = (kind: string, id: string): string =>
  `${kind}-${slugify(id, 128)}`;

/** Store a webhook's URL as a secret; T3 Code returns it only once. */
async function storeWebhook(
  ctx: BehaviorContext,
  scheduledTaskId: string,
  url: string,
): Promise<DataHandle> {
  const name = recordName("webhook", scheduledTaskId);
  try {
    return await ctx.writeResource("webhook", name, {
      scheduledTaskId,
      url,
      createdAt: now(),
    });
  } catch {
    // The cause is dropped because it could quote the URL.
    throw new T3CodeError(
      `Scheduled task ${scheduledTaskId} was created, but its webhook URL could not be stored. Add a vault to the repository, and copy the URL from T3 Code's settings. Do not create the task again.`,
    );
  }
}

async function storeTask(
  ctx: BehaviorContext,
  { webhookUrl, ...task }: z.output<typeof SaveResult>,
): Promise<DataHandle[]> {
  const saved = await ctx.writeResource(
    "task",
    recordName("task", task.scheduledTaskId),
    { ...task, observedAt: now() },
  );
  if (!webhookUrl) return [saved];
  return [saved, await storeWebhook(ctx, task.scheduledTaskId, webhookUrl)];
}

const saveTask = callAndStore("schedule_task", SaveResult, storeTask);

/** Refuse settings T3 Code would reject, or would ignore on an update. */
function assertSave(args: Args): void {
  const given = (name: string) => args[name] !== undefined;
  if (given("scheduledTaskId")) {
    const ignored = ["projectId", "clientRequestId"].filter(given);
    if (!ignored.length) return;
    throw new T3CodeError(
      `An update cannot change ${ignored.join(" or ")}. Remove it.`,
    );
  }
  const missing = ["projectId", "prompt", "schedule"]
    .filter((name) => !given(name));
  if (missing.length) {
    throw new T3CodeError(
      `A new scheduled task needs ${missing.join(", ")}.`,
    );
  }
}

async function create(args: Args, ctx: BehaviorContext): Promise<MethodResult> {
  assertSave(args);
  return await saveTask(args, ctx);
}

function storeTasks(
  ctx: BehaviorContext,
  { tasks }: z.output<typeof ListResult>,
): Promise<DataHandle> {
  return ctx.writeResource("tasks", "tasks", { tasks, observedAt: now() });
}

async function storeDeletion(
  ctx: BehaviorContext,
  { scheduledTaskId, deleted }: z.output<typeof DeleteResult>,
): Promise<DataHandle> {
  if (deleted) {
    await ctx.deleteResource?.(recordName("task", scheduledTaskId));
    await ctx.deleteResource?.(recordName("webhook", scheduledTaskId));
  }
  const name = recordName("deletion", scheduledTaskId);
  return await ctx.writeResource("deletion", name, {
    scheduledTaskId,
    deleted,
    observedAt: now(),
  });
}

async function storeRun(
  ctx: BehaviorContext,
  run: z.output<typeof RunResult>,
): Promise<DataHandle> {
  const handle = await ctx.writeResource(
    "run",
    recordName("run", run.taskId),
    { ...run, observedAt: now() },
  );
  if (run.threadId || run.lastRunQueued) return handle;
  throw new T3CodeError(
    `Scheduled task ${run.taskId} did not start. ${run.lastRunError ?? ""}`
      .trim(),
  );
}

/** Creates, lists, deletes, and runs scheduled tasks. */
export const behavior = {
  type: "@josh/t3code/schedule",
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
    task: {
      description: "One scheduled task",
      schema: z.object({
        scheduledTaskId: z.string(),
        title: z.string(),
        prompt: z.string().optional(),
        enabled: z.boolean(),
        projectId: z.string(),
        boundThreadId: z.string().nullable(),
        freshSession: z.boolean(),
        sendMode: z.string().optional(),
        schedule: z.object({
          type: z.string(),
          everyMs: z.number().optional(),
          timeOfDay: z.string().optional(),
          weekdays: z.array(z.number()).optional(),
          runAt: z.string().optional(),
          signature: z.object({
            header: z.string(),
            encoding: z.string(),
            prefix: z.string(),
          }).nullish(),
          maxDeliveryAgeMinutes: z.number().nullish(),
          dedupe: z.record(z.string(), z.unknown()).optional(),
          filters: z.array(z.record(z.string(), z.unknown())).optional(),
        }),
        nextRunAt: z.string().nullable(),
        lastRunStatus: z.string(),
        lastRunQueued: z.boolean().optional(),
        webhookSignature: z.string().optional(),
        blockedByPolicy: z.string().optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    tasks: {
      description: "Scheduled tasks; prompts appear only when one is named",
      schema: z.object({
        tasks: z.array(z.object({
          scheduledTaskId: z.string(),
          title: z.string(),
          prompt: z.string().optional(),
          enabled: z.boolean(),
          projectId: z.string(),
          boundThreadId: z.string().nullable(),
          freshSession: z.boolean(),
          sendMode: z.string().optional(),
          schedule: z.object({
            type: z.string(),
            everyMs: z.number().optional(),
            timeOfDay: z.string().optional(),
            weekdays: z.array(z.number()).optional(),
            runAt: z.string().optional(),
            signature: z.object({
              header: z.string(),
              encoding: z.string(),
              prefix: z.string(),
            }).nullish(),
            maxDeliveryAgeMinutes: z.number().nullish(),
            dedupe: z.record(z.string(), z.unknown()).optional(),
            filters: z.array(z.record(z.string(), z.unknown())).optional(),
          }),
          nextRunAt: z.string().nullable(),
          lastRunStatus: z.string(),
          lastRunQueued: z.boolean().optional(),
          webhookSignature: z.string().optional(),
          blockedByPolicy: z.string().optional(),
        })),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    webhook: {
      description: "The URL that starts a webhook task; the URL is a secret",
      schema: z.object({
        scheduledTaskId: z.string(),
        url: z.string().meta({ sensitive: true }),
        createdAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    run: {
      description: "The latest run started by hand",
      schema: z.object({
        taskId: z.string(),
        threadId: z.string().nullable(),
        link: z.string().nullable(),
        lastRunStatus: z.string(),
        lastRunQueued: z.boolean(),
        lastRunError: z.string().nullable(),
        runCount: z.number(),
        nextRunAt: z.string().nullable(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: {
      description: "A deleted scheduled task",
      schema: z.object({
        scheduledTaskId: z.string(),
        deleted: z.boolean(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    create: {
      description: "Schedule a task, or update the one scheduledTaskId names",
      arguments: z.object({
        scheduledTaskId: z.string().min(1).optional().describe(
          "Update this task. Only the settings given change.",
        ),
        projectId: z.string().min(1).optional().describe(
          "Needed for a new task.",
        ),
        prompt: z.string().trim().min(1).max(120_000).optional().describe(
          "Needed for a new task. Treat webhook values in it as untrusted.",
        ),
        schedule: z.discriminatedUnion("type", [
          z.object({
            type: z.literal("interval"),
            everyMs: z.number().int().min(60_000),
          }),
          z.object({
            type: z.literal("fixed_time"),
            timeOfDay: z.string().regex(/^([01]?\d|2[0-3]):([0-5]\d)$/)
              .describe("The T3 Code server's local time, such as 09:30."),
            weekdays: z.array(z.number().int().min(0).max(6)).optional()
              .describe("0 is Sunday. Every day by default."),
          }),
          z.object({
            type: z.literal("once"),
            runAt: z.iso.datetime({ offset: true }),
          }),
          z.object({
            type: z.literal("webhook"),
            signature: z.object({
              header: z.string().trim().min(1),
              encoding: z.enum(["hex", "base64"]),
              prefix: z.string(),
              secret: z.string().trim().min(1).meta({ sensitive: true })
                .optional().describe(
                  "Signing secret; use a vault reference. Omit to keep the stored one.",
                ),
            }).nullable().optional(),
            maxDeliveryAgeMinutes: z.number().int().min(1).max(1_440)
              .nullable().optional(),
            dedupe: z.object({
              replayKey: z.string().min(1).optional(),
              coalesceKey: z.string().min(1).optional(),
              coalesceWindowSeconds: z.number().int().min(10).max(3_600)
                .optional(),
            }).optional(),
            filters: z.array(z.discriminatedUnion("op", [
              z.object({
                op: z.enum(["equals", "notEquals", "startsWith"]),
                path: z.string().regex(/^(body|headers|query)(\.|$)/),
                value: z.string(),
              }),
              z.object({
                op: z.literal("in"),
                path: z.string().regex(/^(body|headers|query)(\.|$)/),
                value: z.array(z.string().min(1)).min(1),
              }),
              z.object({
                op: z.literal("exists"),
                path: z.string().regex(/^(body|headers|query)(\.|$)/),
              }),
            ])).max(16).optional(),
          }),
        ]).optional().describe("Needed for a new task."),
        title: z.string().trim().min(1).max(512).optional(),
        enabled: z.boolean().optional().describe("Set false to pause."),
        freshSession: z.boolean().optional().describe(
          "Keep one thread, but start each run in a new session.",
        ),
        bindToCurrentThread: z.literal(false).optional().describe(
          "Set false to detach a task from its thread. Only an agent inside T3 Code can attach one.",
        ),
        sendMode: z.enum(["queue", "auto"]).optional(),
        clientRequestId: z.string().trim().min(1).max(256).optional().describe(
          "Reuse it to retry creating the same task.",
        ),
      }),
      execute: create,
    },
    list: {
      description: "Record scheduled tasks",
      arguments: z.object({
        projectId: z.string().min(1).optional(),
        scheduledTaskId: z.string().min(1).optional().describe(
          "Record only this task, with its prompt.",
        ),
      }),
      execute: callAndStore("list_scheduled_tasks", ListResult, storeTasks),
    },
    delete: {
      description: "Delete a scheduled task",
      arguments: z.object({
        scheduledTaskId: z.string().min(1),
      }),
      execute: callAndStore(
        "delete_scheduled_task",
        DeleteResult,
        storeDeletion,
      ),
    },
    runNow: {
      description: "Start a scheduled task now, without waiting for it",
      arguments: z.object({
        taskId: z.string().min(1).describe("The task's scheduledTaskId."),
      }),
      execute: callAndStore("run_scheduled_task_now", RunResult, storeRun),
    },
  },
};
