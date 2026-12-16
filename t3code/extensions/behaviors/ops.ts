// SPDX-License-Identifier: MIT
/**
 * Reads a T3 Code server's usage, health, and diffs, and manages its guest
 * links, workflow definitions, and webhook tokens.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import { type DataHandle, type MethodResult, now } from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { resolvePath, taggedSlug } from "./_lib/prompts.ts";
import { JsonObject, type JsonRecord } from "./_lib/schemas.ts";
import {
  keepDeclared,
  recordName,
  rpcMethod,
  type ServerContext,
  storeSecret,
  withServer,
} from "./_lib/server.ts";

interface TaskTarget {
  scheduledTaskId: string;
}

// Named by a function so that the behavior below can refer to its own schemas.
function schemaOf(spec: string): z.ZodType<JsonRecord> {
  const resources: Record<string, { schema: z.ZodType<JsonRecord> }> =
    behavior.resources;
  return resources[spec].schema;
}

const Pricing = z.object({
  status: z.string(),
  source: z.string(),
  fetchedAt: z.string().nullable(),
  knownModels: z.number(),
});
const DefinitionProblem = z.object({
  message: z.string(),
  file: z.string().optional(),
  line: z.number().optional(),
});
const ModelPattern = z.strictObject({
  provider: z.string().min(1).optional(),
  model: z.string().min(1),
});

/** Read a value T3 Code sends as `{ _tag: "Some", value }` or `{ _tag: "None" }`. */
const OptionalField = z.object({ value: z.unknown().optional() }).optional()
  .catch(undefined);
const TraceReply = z.looseObject({
  firstSpanAt: OptionalField,
  lastSpanAt: OptionalField,
  partialFailure: OptionalField,
  error: OptionalField,
});

function normalizeTrace(reply: JsonRecord | null) {
  const parsed = TraceReply.safeParse(reply);
  if (!parsed.success) return reply ?? {};
  const { firstSpanAt, lastSpanAt, partialFailure, error, ...rest } =
    parsed.data;
  return {
    ...rest,
    firstSpanAt: firstSpanAt?.value ?? null,
    lastSpanAt: lastSpanAt?.value ?? null,
    partialFailure: partialFailure?.value ?? false,
    error: error?.value ?? null,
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
      share?: object;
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
      task?: { webhook?: { url?: string | null } };
    };
    const { url, ...webhook } = reply?.task?.webhook ?? {};
    const webhookData: JsonRecord = { ...webhook, scheduledTaskId };
    // Null while T3 Connect is off; the path still works on the server itself.
    if (url) webhookData.url = url;
    const record = keepDeclared(tag, schemaOf("webhook"), webhookData);
    return await storeSecret(
      ctx,
      "webhook",
      recordName("webhook", scheduledTaskId),
      record,
      "The new webhook URL could not be stored. The old one no longer works. Copy the new one from T3 Code's settings.",
    );
  });
}

function serverInfo(
  _args: Record<string, never>,
  ctx: ServerContext,
): Promise<MethodResult> {
  const path = "/.well-known/t3/environment";
  return withServer(ctx, "serverInfo", async (server) => {
    const reply = await server.httpJson(path, { authorize: false });
    const record = keepDeclared(path, schemaOf("server"), reply);
    return await ctx.writeResource("server", "server", record);
  });
}

/** What T3 Code returns for a range of turns. */
const DiffReply = z.object({
  threadId: z.string(),
  fromTurnCount: z.number(),
  toTurnCount: z.number(),
  diff: z.string(),
  repositories: z.array(z.object({
    name: z.string(),
    repositoryPath: z.string(),
    relativePath: z.string(),
    diff: z.string(),
  })).optional(),
});

/** Where a file's text is stored, and how much of it there is. */
const StoredText = z.object({
  fileName: z.string().describe("The stored file that holds the text."),
  fileVersion: z.number().describe(
    "The stored file version that holds the text.",
  ),
  bytes: z.number(),
});
const StoredDiff = StoredText.extend({
  truncated: z.boolean().describe("True when T3 Code cut the diff off."),
});

/** Store text as a file, and describe it for the record beside it. */
async function storeText(
  ctx: ServerContext,
  spec: string,
  fileName: string,
  text: string,
): Promise<{ handle: DataHandle; stored: z.output<typeof StoredText> }> {
  const handle = await ctx.createFileWriter(spec, fileName).writeText(text);
  const bytes = new TextEncoder().encode(text).length;
  return {
    handle,
    stored: { fileName, fileVersion: handle.version ?? 1, bytes },
  };
}

async function storePatch(ctx: ServerContext, fileName: string, diff: string) {
  const { handle, stored } = await storeText(ctx, "diffPatch", fileName, diff);
  const truncated = diff.trimEnd().endsWith("[truncated]");
  return { handle, stored: { ...stored, truncated } };
}

/** Build a method that stores a diff's text as files beside a small record. */
function recordDiff(tag: string, kind: string) {
  return (
    args: { threadId: string },
    ctx: ServerContext,
  ): Promise<MethodResult> =>
    withServer(ctx, tag, async (server) => {
      const { diff, repositories, ...range } = keepDeclared(
        tag,
        DiffReply,
        await server.call(tag, args),
      );
      const patch = `${kind}-patch`;
      const repoPatch = `${kind}-repo-patch`;
      const name = recordName(patch, args.threadId);
      const whole = await storePatch(ctx, name, diff);
      const handles = [whole.handle];
      const parts: object[] = [];
      for (const { diff, ...repository } of repositories ?? []) {
        const key = taggedSlug(
          `${args.threadId}-${repository.relativePath}`,
          JSON.stringify([args.threadId, repository.relativePath]),
        );
        const part = await storePatch(ctx, recordName(repoPatch, key), diff);
        handles.push(part.handle);
        parts.push({ ...repository, ...part.stored });
      }
      const diffRecord: JsonRecord = {
        ...range,
        ...whole.stored,
        updatedAt: now(),
      };
      if (repositories) diffRecord.repositories = parts;
      const record = await ctx.writeResource(
        "diff",
        recordName(kind, args.threadId),
        diffRecord,
      );
      return [...handles, record];
    });
}

const DefinitionSummary = z.object({
  name: z.string(),
  workflows: z.array(z.string()),
  problems: z.array(DefinitionProblem),
});
const DefinitionFolder = z.object({
  directory: z.string(),
  single: z.boolean().describe("True when the server uses one fixed file."),
  problems: z.array(DefinitionProblem),
  revision: z.number(),
  problem: z.string().nullable(),
});
/** What T3 Code returns about the files that define its workflows. */
const DefinitionsReply = DefinitionFolder.extend({
  files: z.array(DefinitionSummary.extend({ source: z.string() })),
});

/** Keep the one file asked for, or all of them. */
function selectDefinition(
  reply: JsonRecord | null,
  { name }: { name?: string },
) {
  if (name === undefined || !reply) return reply;
  const parsedFiles = z.array(z.looseObject({ name: z.string() }))
    .safeParse(reply.files);
  const files = parsedFiles.success
    ? parsedFiles.data.filter((file) => file.name === name)
    : [];
  if (files.length) return { ...reply, files };
  throw new T3CodeError(`T3 Code has no workflow definition file ${name}.`);
}

/** Store each definition's source as a file beside a record that lists them. */
function getWorkflowDef(
  args: { name?: string },
  ctx: ServerContext,
): Promise<MethodResult> {
  const tag = "workflows.getDefinition";
  return withServer(ctx, tag, async (server) => {
    const raw = await server.call(tag, {});
    const parsedReply = JsonObject.safeParse(raw);
    const { files, ...folder } = keepDeclared(
      tag,
      DefinitionsReply,
      selectDefinition(parsedReply.success ? parsedReply.data : null, args),
    );
    const handles: DataHandle[] = [];
    const listed: object[] = [];
    for (const { source, ...file } of files) {
      const { handle, stored } = await storeText(
        ctx,
        "workflowSource",
        recordName("workflow-source", taggedSlug(file.name, file.name)),
        source,
      );
      handles.push(handle);
      listed.push({ ...file, ...stored });
    }
    const name = args.name === undefined
      ? "workflowDefs"
      : recordName("workflow-def", args.name);
    const record = await ctx.writeResource("workflowDefs", name, {
      ...folder,
      files: listed,
      updatedAt: now(),
    });
    return [...handles, record];
  });
}

/** The stored result of saving or deleting a definition file. */
const DefinitionChange = z.object({
  name: z.string(),
  action: z.enum(["save", "delete"]),
  changed: z.boolean(),
  problems: z.array(DefinitionProblem),
  updatedAt: z.iso.datetime(),
});

/** Fail when a definition change was refused, or was saved but does not run. */
function assertChanged(record: z.output<typeof DefinitionChange>): void {
  const { problems } = record;
  if (record.changed && !problems.length) return;
  const outcome = record.changed
    ? "was changed, but T3 Code does not run the new version"
    : "was not changed";
  const reasons = problems.map(({ message }) => message).join(" ");
  throw new T3CodeError(`${record.name} ${outcome}. ${reasons}`.trim());
}

const saveDefinition = rpcMethod(() => DefinitionChange, {
  tag: "workflows.saveDefinition",
  spec: "workflowChange",
  name: ({ name }: { name: string; source: string }) =>
    recordName("workflow-change", name),
  prepare: (reply, { name }) => ({ ...reply, name, action: "save" }),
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
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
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
      .default(16_777_216).describe("Largest response to accept, in bytes."),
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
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
        pricing: Pricing,
        accessRequests: z.array(z.object({
          instanceId: z.string(),
          provider: z.string(),
          paths: z.array(z.string()),
        })).optional().describe(
          "Providers left out until T3 Code is allowed to read their files.",
        ),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 30,
    },
    usageRates: {
      description: "The model price list in use",
      schema: Pricing.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    diff: {
      description:
        "The range and size of a diff, whose text is in a diffPatch file",
      schema: z.object({
        threadId: z.string(),
        fromTurnCount: z.number(),
        toTurnCount: z.number(),
        ...StoredDiff.shape,
        repositories: z.array(StoredDiff.extend({
          name: z.string(),
          repositoryPath: z.string(),
          relativePath: z.string(),
        })).optional(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    workflowDefs: {
      description:
        "The files that define the server's workflows, without their text",
      schema: DefinitionFolder.extend({
        files: z.array(DefinitionSummary.extend(StoredText.shape)),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    workflowChange: {
      description: "The result of saving or deleting a definition file",
      schema: DefinitionChange,
      lifetime: "7d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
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
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  files: {
    diffPatch: {
      description: "A unified diff of file changes; may contain secrets",
      contentType: "text/plain; charset=utf-8",
      lifetime: "7d",
      garbageCollection: 10,
    },
    workflowSource: {
      description: "The source of one workflow definition file",
      contentType: "text/typescript; charset=utf-8",
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    serverInfo: {
      description: "Check that the server answers, and record its version",
      kind: "read",
      arguments: z.object({}),
      execute: serverInfo,
    },
    usageSummary: {
      description:
        "Record token use and cost between two days. Needs diagnostics:read",
      kind: "read",
      arguments: z.object({
        sinceDay: z.iso.date().describe("First day, such as 2026-12-01."),
        untilDay: z.iso.date().describe("Last day, included."),
        timeZone: z.string().min(1).default("UTC").describe(
          "IANA time zone that days are counted in.",
        ),
        resolution: z.enum(["day", "hour"]).optional().describe(
          "Group the numbers by day or by hour.",
        ),
        awaitRefresh: z.boolean().optional().describe(
          "Wait for a new scan instead of accepting the last one.",
        ),
        maxStaleMs: z.number().int().min(0).optional().describe(
          "Accept a finished scan up to this old.",
        ),
        modelFilter: z.strictObject({
          include: z.array(ModelPattern).optional(),
          exclude: z.array(ModelPattern).optional(),
        }).optional().describe(
          "Count only models in include, and none in exclude.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "server.getUsageSummary",
        spec: "usage",
      }),
    },
    refreshUsageRates: {
      description: "Fetch current model prices. Needs diagnostics:read",
      kind: "action",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.refreshUsageRates",
        spec: "usageRates",
      }),
    },
    hostResources: {
      description: "Record CPU, memory, and disks. Needs orchestration:read",
      kind: "read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getHostResources",
        spec: "hostResources",
      }),
    },
    databaseStorage: {
      description: "Record the database's size. Needs orchestration:read",
      kind: "read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getDatabaseStorage",
        spec: "databaseStorage",
        stream: true,
        prepare: (reply) => ({ ...reply, available: Boolean(reply) }),
      }),
    },
    traceDiagnostics: {
      description: "Summarize the server's trace. Needs diagnostics:read",
      kind: "read",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.getTraceDiagnostics",
        spec: "traceDiagnostics",
        prepare: normalizeTrace,
      }),
    },
    storageCleanup: {
      description:
        "Delete old worktrees, browser files, and logs now, by the server's own cleanup settings. Needs settings:write",
      kind: "action",
      arguments: z.object({}),
      execute: rpcMethod(schemaOf, {
        tag: "server.runStorageCleanup",
        spec: "storageCleanup",
      }),
    },
    createGuestShare: {
      description:
        "Create a 24-hour guest link to a thread, replacing its last one. Needs access:write and orchestration:read",
      kind: "create",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
      }),
      execute: createGuestShare,
    },
    turnDiff: {
      description:
        "Record the changes between two turns. Needs orchestration:read",
      kind: "read",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        fromTurnCount: z.number().int().min(0).describe(
          "Turns finished before the changes; 0 is the thread's start.",
        ),
        toTurnCount: z.number().int().min(0).describe(
          "Turns finished after the changes.",
        ),
        ignoreWhitespace: z.boolean().optional().describe(
          "Leave out changes to spaces only.",
        ),
      }),
      execute: recordDiff("orchestration.getTurnDiff", "turn-diff"),
    },
    threadDiff: {
      description:
        "Record all changes up to one turn. Needs orchestration:read",
      kind: "read",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        toTurnCount: z.number().int().min(0).describe(
          "Turns finished after the changes.",
        ),
        ignoreWhitespace: z.boolean().optional().describe(
          "Leave out changes to spaces only.",
        ),
      }),
      execute: recordDiff("orchestration.getFullThreadDiff", "thread-diff"),
    },
    getWorkflowDef: {
      description:
        "Record T3 Code workflow definition files. Needs filesystem:read",
      kind: "read",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Record only this file. Every file by default.",
        ),
      }),
      execute: getWorkflowDef,
    },
    saveWorkflowDef: {
      description:
        "Create or replace a T3 Code workflow definition file, which the server runs as code. Needs terminal:operate",
      kind: "update",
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
      description:
        "Delete a T3 Code workflow definition file. Needs terminal:operate",
      kind: "action",
      arguments: z.object({
        name: z.string().min(1).describe("File name, from getWorkflowDef."),
      }),
      execute: rpcMethod(() => DefinitionChange, {
        tag: "workflows.deleteDefinition",
        spec: "workflowChange",
        name: ({ name }: { name: string }) =>
          recordName("workflow-change", name),
        prepare: (reply, { name }) => ({ ...reply, name, action: "delete" }),
        check: assertChanged,
      }),
    },
    webhookDeliveries: {
      description:
        "Record requests a webhook task received. Needs orchestration:operate",
      kind: "list",
      arguments: z.object({
        scheduledTaskId: z.string().min(1).describe(
          "Webhook task id, from schedule list.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "scheduledTasks.listWebhookDeliveries",
        spec: "webhookDeliveries",
        name: ({ scheduledTaskId }: TaskTarget) =>
          recordName("webhook-deliveries", scheduledTaskId),
        payload: ({ scheduledTaskId }) => ({
          id: scheduledTaskId,
          // Without this, the server hides outcomes added in later releases.
          acceptAnyOutcome: true,
        }),
        prepare: (reply, { scheduledTaskId }) => ({
          ...reply,
          scheduledTaskId,
        }),
      }),
    },
    rotateWebhookToken: {
      description:
        "Replace a webhook task's URL; the old one stops working at once. Needs orchestration:operate",
      kind: "action",
      arguments: z.object({
        scheduledTaskId: z.string().min(1).describe(
          "Webhook task id, from schedule list.",
        ),
      }),
      execute: rotateWebhookToken,
    },
  },
};
rejectUnknownArguments(behavior);
