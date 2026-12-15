// SPDX-License-Identifier: MIT
/**
 * Reads a T3 Code server's usage, health, and diffs, and manages its guest
 * links, workflow definitions, and webhook tokens.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { MethodResult } from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { resolvePath } from "./_lib/prompts.ts";
import {
  keepDeclared,
  recordName,
  rpcMethod,
  type ServerContext,
  storeSecret,
  withServer,
} from "./_lib/server.ts";

type Args = Record<string, unknown>;

// Named by a function so that the behavior below can refer to its own schemas.
function schemaOf(spec: string): z.ZodType<Args> {
  const resources: Record<string, { schema: z.ZodType<Args> }> =
    behavior.resources;
  return resources[spec].schema;
}

/** Read a value T3 Code sends as `{ _tag: "Some", value }` or `{ _tag: "None" }`. */
const optional = (option?: { value?: unknown }): unknown =>
  option?.value ?? null;

function shapeTrace(reply: Record<string, { value?: unknown }>): Args {
  return {
    ...reply,
    firstSpanAt: optional(reply.firstSpanAt),
    lastSpanAt: optional(reply.lastSpanAt),
    partialFailure: optional(reply.partialFailure) ?? false,
    error: optional(reply.error),
  };
}

function createGuestShare(
  { threadId }: { threadId: string },
  ctx: ServerContext,
): Promise<MethodResult> {
  const tag = "guestShare.create";
  return withServer(ctx, tag, async (server) => {
    const reply = await server.call(tag, { threadId }) as {
      url?: unknown;
      share?: Args;
    };
    const record = keepDeclared(tag, schemaOf("guestShare"), {
      ...reply?.share,
      threadId,
      url: reply?.url,
    });
    return await storeSecret(
      ctx,
      "guestShare",
      recordName("guest-share", threadId),
      record,
      `The guest link could not be stored. The link for thread ${threadId} is live until it expires or is turned off in T3 Code.`,
    );
  });
}

function rotateWebhookToken(
  { scheduledTaskId }: { scheduledTaskId: string },
  ctx: ServerContext,
): Promise<MethodResult> {
  const tag = "scheduledTasks.rotateWebhookToken";
  return withServer(ctx, tag, async (server) => {
    const reply = await server.call(tag, { id: scheduledTaskId }) as {
      task?: { webhook?: Args };
    };
    const { url, ...webhook } = reply?.task?.webhook ?? {};
    const record = keepDeclared(tag, schemaOf("webhook"), {
      ...webhook,
      scheduledTaskId,
      // Null while T3 Connect is off; the path still works on the server itself.
      ...(url ? { url } : {}),
    });
    return await storeSecret(
      ctx,
      "webhook",
      recordName("webhook", scheduledTaskId),
      record,
      "The new webhook URL could not be stored. The old one no longer works. Copy the new one from T3 Code's settings.",
    );
  });
}

function serverInfo(_args: Args, ctx: ServerContext): Promise<MethodResult> {
  const path = "/.well-known/t3/environment";
  return withServer(ctx, "serverInfo", async (server) => {
    const reply = await server.httpJson(path, { authorize: false });
    const record = keepDeclared(path, schemaOf("server"), reply);
    return await ctx.writeResource("server", "server", record);
  });
}

interface DefinitionFile {
  name: string;
}

/** Keep the one file asked for, or all of them. */
function selectDefinition(
  reply: { files?: DefinitionFile[] },
  { name }: Args,
): unknown {
  if (name === undefined) return reply;
  const files = reply?.files?.filter((file) => file.name === name) ?? [];
  if (files.length) return { ...reply, files };
  throw new T3CodeError(`T3 Code has no workflow definition file ${name}.`);
}

/** Fail when a definition change was refused, or was saved but does not run. */
function assertChanged(record: Args): void {
  const problems = record.problems as { message: string }[];
  if (record.changed && !problems.length) return;
  const outcome = record.changed
    ? "was changed, but T3 Code does not run the new version"
    : "was not changed";
  const reasons = problems.map(({ message }) => message).join(" ");
  throw new T3CodeError(`${record.name} ${outcome}. ${reasons}`.trim());
}

const saveDefinition = rpcMethod(schemaOf, {
  tag: "workflows.saveDefinition",
  spec: "workflowChange",
  name: ({ name }) => recordName("workflow-change", name),
  shape: (reply, { name }) => ({ ...reply, name, action: "save" }),
  check: assertChanged,
});

async function saveWorkflowDef(
  { name, source, sourceFile }: {
    name: string;
    source?: string;
    sourceFile?: string;
  },
  ctx: ServerContext,
): Promise<MethodResult> {
  if ((source === undefined) === (sourceFile === undefined)) {
    throw new T3CodeError("Set exactly one of source and sourceFile.");
  }
  const text = source ??
    await Deno.readTextFile(resolvePath(sourceFile!, ctx.repoDir));
  return await saveDefinition({ name, source: text }, ctx);
}

/** Reads server telemetry and manages guest links, workflows, and webhooks. */
export const behavior = {
  type: "@josh/t3code/ops",
  version: "2026.12.15.1",
  reports: ["@josh/t3code-summary"],
  globalArguments: z.object({
    url: z.url({ protocol: /^https?$/ }).describe(
      "T3 Code server address, such as https://t3.example.com. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .describe(
        "Access token from t3 auth session issue; use a vault reference. MCP tokens do not work here.",
      ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216),
  }),
  resources: {
    server: {
      description: "The server's identity, version, and features",
      schema: z.object({
        environmentId: z.string(),
        label: z.string(),
        platform: z.object({
          os: z.string(),
          arch: z.string(),
          machine: z.string().optional(),
        }),
        serverVersion: z.string(),
        orchestrationProtocolVersion: z.number().optional(),
        databaseMigration: z.number().optional(),
        alwaysOn: z.boolean().optional(),
        capabilities: z.record(z.string(), z.unknown()),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    usage: {
      description: "Tokens and cost by day, provider, and model",
      schema: z.object({
        readAt: z.string(),
        timeZone: z.string(),
        sinceDay: z.string(),
        untilDay: z.string(),
        buckets: z.array(z.object({
          day: z.string(),
          hourStart: z.string().optional(),
          provider: z.string(),
          model: z.string(),
          totals: z.object({
            uncachedInputTokens: z.number(),
            cachedInputTokens: z.number(),
            cacheCreationTokens: z.number(),
            outputTokens: z.number(),
            reasoningTokens: z.number(),
          }),
          costUsd: z.number(),
          cacheSavingsUsd: z.number(),
          costSource: z.string(),
          records: z.number(),
          unpricedRecords: z.number(),
          sessions: z.number(),
        })),
        sources: z.array(z.object({
          fingerprint: z.object({
            hostId: z.string(),
            provider: z.string(),
            resolvedHomePath: z.string(),
          }),
          status: z.string(),
          scannedFiles: z.number(),
          skippedFiles: z.number(),
          malformedRecords: z.number(),
          distinctSessions: z.number(),
          message: z.string().nullable(),
          refreshing: z.boolean().optional().describe(
            "True when the numbers predate a scan still running.",
          ),
        })),
        pricing: z.object({
          status: z.string(),
          source: z.string(),
          fetchedAt: z.string().nullable(),
          knownModels: z.number(),
        }),
        accessRequests: z.array(z.object({
          instanceId: z.string(),
          provider: z.string(),
          paths: z.array(z.string()),
        })).optional().describe(
          "Providers left out until T3 Code is allowed to read their files.",
        ),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 30,
    },
    usageRates: {
      description: "The model price list in use",
      schema: z.object({
        status: z.string(),
        source: z.string(),
        fetchedAt: z.string().nullable(),
        knownModels: z.number(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    hostResources: {
      description: "The machine's CPU, memory, and disks",
      schema: z.object({
        sampledAt: z.number(),
        cpuUtilization: z.number().nullable().describe("From 0 to 1."),
        cpuCount: z.number(),
        availableMemoryBytes: z.number(),
        totalMemoryBytes: z.number(),
        diskFreeBytes: z.number().nullish(),
        diskTotalBytes: z.number().nullish(),
        disks: z.array(z.object({
          mount: z.string(),
          label: z.string().optional(),
          freeBytes: z.number(),
          totalBytes: z.number(),
          isT3Storage: z.boolean().optional(),
        })).optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 30,
    },
    databaseStorage: {
      description: "The size of T3 Code's database",
      schema: z.object({
        available: z.boolean().describe(
          "False when the server has not measured its database.",
        ),
        databaseBytes: z.number().optional(),
        reclaimableBytes: z.number().optional(),
        incrementalVacuumEnabled: z.boolean().optional(),
        compactCommand: z.string().optional(),
        canReclaim: z.boolean().optional(),
        reclaimFailure: z.string().optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 30,
    },
    traceDiagnostics: {
      description: "Failures, slow spans, and warnings in the server's trace",
      schema: z.object({
        traceFilePath: z.string(),
        readAt: z.string(),
        recordCount: z.number(),
        parseErrorCount: z.number(),
        firstSpanAt: z.string().nullable(),
        lastSpanAt: z.string().nullable(),
        failureCount: z.number(),
        interruptionCount: z.number(),
        slowSpanThresholdMs: z.number(),
        slowSpanCount: z.number(),
        logLevelCounts: z.record(z.string(), z.number()),
        topSpansByCount: z.array(z.object({
          name: z.string(),
          count: z.number(),
          failureCount: z.number(),
          totalDurationMs: z.number(),
          averageDurationMs: z.number(),
          maxDurationMs: z.number(),
        })),
        slowestSpans: z.array(z.object({
          name: z.string(),
          durationMs: z.number(),
          endedAt: z.string(),
          traceId: z.string(),
          spanId: z.string(),
        })),
        commonFailures: z.array(z.object({
          name: z.string(),
          cause: z.string(),
          count: z.number(),
          lastSeenAt: z.string(),
          traceId: z.string(),
          spanId: z.string(),
        })),
        latestFailures: z.array(z.object({
          name: z.string(),
          cause: z.string(),
          durationMs: z.number(),
          endedAt: z.string(),
          traceId: z.string(),
          spanId: z.string(),
        })),
        latestWarningAndErrorLogs: z.array(z.object({
          spanName: z.string(),
          level: z.string(),
          message: z.string(),
          seenAt: z.string(),
          traceId: z.string(),
          spanId: z.string(),
        })),
        partialFailure: z.boolean().describe(
          "True when some trace files could not be read.",
        ),
        error: z.object({ kind: z.string(), message: z.string() }).nullable(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    storageCleanup: {
      description: "What a storage cleanup removed and kept",
      schema: z.object({
        trigger: z.string(),
        startedAt: z.string(),
        finishedAt: z.string(),
        entries: z.array(z.object({
          kind: z.string(),
          outcome: z.string(),
          reason: z.string(),
          path: z.string().nullable(),
          projectPath: z.string().nullish(),
          threadId: z.string().nullable(),
          threadTitle: z.string().nullable(),
          bytes: z.number().nullish(),
          files: z.number().nullish(),
        })),
        counts: z.object({
          removed: z.number(),
          kept: z.number(),
          failed: z.number(),
        }),
        omittedCount: z.number(),
        bytesFreed: z.number().default(0),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    guestShare: {
      description: "A guest link to one thread; the URL is a secret",
      schema: z.object({
        threadId: z.string(),
        id: z.string(),
        host: z.string(),
        createdAt: z.string(),
        expiresAt: z.string(),
        url: z.string().min(1).meta({ sensitive: true }),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    diff: {
      description: "File changes made over a range of a thread's turns",
      schema: z.object({
        threadId: z.string(),
        fromTurnCount: z.number(),
        toTurnCount: z.number(),
        diff: z.string().describe("Ends with [truncated] when cut off."),
        repositories: z.array(z.object({
          name: z.string(),
          repositoryPath: z.string(),
          relativePath: z.string(),
          diff: z.string(),
        })).optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workflowDefs: {
      description: "The files that define the server's workflows",
      schema: z.object({
        directory: z.string(),
        single: z.boolean().describe(
          "True when the server uses one fixed file.",
        ),
        files: z.array(z.object({
          name: z.string(),
          source: z.string(),
          workflows: z.array(z.string()),
          problems: z.array(z.object({
            message: z.string(),
            file: z.string().optional(),
            line: z.number().optional(),
          })),
        })),
        problems: z.array(z.object({
          message: z.string(),
          file: z.string().optional(),
          line: z.number().optional(),
        })),
        revision: z.number(),
        problem: z.string().nullable(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    workflowChange: {
      description: "The result of saving or deleting a definition file",
      schema: z.object({
        name: z.string(),
        action: z.enum(["save", "delete"]),
        changed: z.boolean(),
        problems: z.array(z.object({
          message: z.string(),
          file: z.string().optional(),
          line: z.number().optional(),
        })),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    webhookDeliveries: {
      description: "Requests a webhook task received, without their content",
      schema: z.object({
        scheduledTaskId: z.string(),
        deliveries: z.array(z.object({
          id: z.string(),
          receivedAt: z.string(),
          method: z.string(),
          contentType: z.string().nullable(),
          bodyBytes: z.number(),
          outcome: z.string(),
          signatureVerified: z.boolean(),
          pendingWindow: z.boolean().optional(),
          missingFields: z.array(z.string()),
          error: z.string().nullable(),
        })),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    webhook: {
      description: "A webhook task's new address, which is a secret",
      schema: z.object({
        scheduledTaskId: z.string(),
        url: z.string().optional().describe("Missing while T3 Connect is off.")
          .meta({ sensitive: true }),
        path: z.string().min(1).meta({ sensitive: true }),
        hasSecret: z.boolean().describe(
          "Whether requests must also be signed.",
        ),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    serverInfo: {
      description: "Check that the server answers, and record its version",
      arguments: z.object({}),
      execute: serverInfo,
    },
    usageSummary: {
      description: "Record token use and cost. Needs diagnostics:read",
      arguments: z.object({
        sinceDay: z.iso.date().describe("First day, such as 2026-12-01."),
        untilDay: z.iso.date().describe("Last day, included."),
        timeZone: z.string().min(1).default("UTC").describe(
          "IANA time zone that days are counted in.",
        ),
        resolution: z.enum(["day", "hour"]).optional(),
        awaitRefresh: z.boolean().optional().describe(
          "Wait for a new scan instead of accepting the last one.",
        ),
        maxStaleMs: z.number().int().min(0).optional().describe(
          "Accept a finished scan up to this old.",
        ),
        modelFilter: z.object({
          include: z.array(z.object({
            provider: z.string().min(1).optional(),
            model: z.string().min(1),
          })).optional(),
          exclude: z.array(z.object({
            provider: z.string().min(1).optional(),
            model: z.string().min(1),
          })).optional(),
        }).optional(),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "server.getUsageSummary",
        spec: "usage",
      }),
    },
    refreshUsageRates: {
      description: "Fetch current model prices. Needs diagnostics:read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.refreshUsageRates",
        spec: "usageRates",
      }),
    },
    hostResources: {
      description: "Record CPU, memory, and disks. Needs orchestration:read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getHostResources",
        spec: "hostResources",
      }),
    },
    databaseStorage: {
      description: "Record the database's size. Needs orchestration:read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getDatabaseStorage",
        spec: "databaseStorage",
        stream: true,
        shape: (reply) => ({ ...reply, available: Boolean(reply) }),
      }),
    },
    traceDiagnostics: {
      description: "Summarize the server's trace. Needs diagnostics:read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getTraceDiagnostics",
        spec: "traceDiagnostics",
        shape: shapeTrace,
      }),
    },
    storageCleanup: {
      description:
        "Delete old worktrees, browser files, and logs now, by the server's own cleanup settings. Needs settings:write",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.runStorageCleanup",
        spec: "storageCleanup",
      }),
    },
    createGuestShare: {
      description:
        "Create a 24-hour guest link to a thread, replacing its last one. Needs access:write and orchestration:read",
      arguments: z.object({ threadId: z.string().min(1) }),
      execute: createGuestShare,
    },
    turnDiff: {
      description:
        "Record the changes between two turns. Needs orchestration:read",
      arguments: z.object({
        threadId: z.string().min(1),
        fromTurnCount: z.number().int().min(0).describe(
          "Turns finished before the changes; 0 is the thread's start.",
        ),
        toTurnCount: z.number().int().min(0).describe(
          "Turns finished after the changes.",
        ),
        ignoreWhitespace: z.boolean().optional(),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "orchestration.getTurnDiff",
        spec: "diff",
        name: ({ threadId }) => recordName("turn-diff", threadId),
      }),
    },
    threadDiff: {
      description:
        "Record all changes up to one turn. Needs orchestration:read",
      arguments: z.object({
        threadId: z.string().min(1),
        toTurnCount: z.number().int().min(0).describe(
          "Turns finished after the changes.",
        ),
        ignoreWhitespace: z.boolean().optional(),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "orchestration.getFullThreadDiff",
        spec: "diff",
        name: ({ threadId }) => recordName("thread-diff", threadId),
      }),
    },
    getWorkflowDef: {
      description: "Record workflow definition files. Needs filesystem:read",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Record only this file. Every file by default.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "workflows.getDefinition",
        spec: "workflowDefs",
        name: ({ name }) =>
          name === undefined
            ? "workflowDefs"
            : recordName("workflow-def", name),
        payload: () => ({}),
        shape: selectDefinition,
      }),
    },
    saveWorkflowDef: {
      description:
        "Create or replace a workflow definition file, which the server runs as code. Needs terminal:operate",
      arguments: z.object({
        name: z.string().min(1).describe("File name in the server's folder."),
        source: z.string().optional().describe("The file's text."),
        sourceFile: z.string().min(1).optional().describe(
          "Read the text from this file in the Swamp repository instead.",
        ),
      }),
      execute: saveWorkflowDef,
    },
    deleteWorkflowDef: {
      description: "Delete a workflow definition file. Needs terminal:operate",
      arguments: z.object({ name: z.string().min(1) }),
      execute: rpcMethod(schemaOf, {
        tag: "workflows.deleteDefinition",
        spec: "workflowChange",
        name: ({ name }) => recordName("workflow-change", name),
        shape: (reply, { name }) => ({ ...reply, name, action: "delete" }),
        check: assertChanged,
      }),
    },
    webhookDeliveries: {
      description:
        "Record requests a webhook task received. Needs orchestration:operate",
      arguments: z.object({ scheduledTaskId: z.string().min(1) }),
      execute: rpcMethod(schemaOf, {
        tag: "scheduledTasks.listWebhookDeliveries",
        spec: "webhookDeliveries",
        name: ({ scheduledTaskId }) =>
          recordName("webhook-deliveries", scheduledTaskId),
        payload: ({ scheduledTaskId }) => ({
          id: scheduledTaskId,
          // Without this, the server hides outcomes added in later releases.
          acceptAnyOutcome: true,
        }),
        shape: (reply, { scheduledTaskId }) => ({ ...reply, scheduledTaskId }),
      }),
    },
    rotateWebhookToken: {
      description:
        "Replace a webhook task's URL; the old one stops working at once. Needs orchestration:operate",
      arguments: z.object({ scheduledTaskId: z.string().min(1) }),
      execute: rotateWebhookToken,
    },
  },
};
