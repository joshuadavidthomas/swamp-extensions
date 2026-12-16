// SPDX-License-Identifier: MIT
/** Shared Zod shapes for connection settings, tool results, and stored records. @module */
import { z } from "npm:zod@4";

/** Permission modes, narrowest first. */
export const RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

/** Run statuses that will not change again. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

/**
 * Global arguments every T3 Code behavior accepts. Behaviors repeat these as
 * literals so static tools can read them; the contract test keeps them equal.
 */
export const ConnectionSchema = z.object({
  transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
    "auto uses MCP when url is set and the local t3 command otherwise.",
  ),
  url: z.url({ protocol: /^https?$/ }).optional().describe(
    "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
  ),
  token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true }).optional()
    .describe("MCP bearer token; use a vault reference."),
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
    .default(16_777_216).describe("Largest response to accept, in bytes."),
});
/** Parsed connection settings. */
export type Connection = z.output<typeof ConnectionSchema>;

/** Provider instance, model, and model options. */
export const ModelSelectionSchema = z.strictObject({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});
/** A model choice for a thread. */
export type ModelSelection = z.output<typeof ModelSelectionSchema>;

/** Where a new thread works. */
export const WorkspaceStrategySchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("root"),
    branch: z.string().min(1).optional(),
  }),
  z.strictObject({
    type: z.literal("existing_worktree"),
    worktreePath: z.string().min(1),
    branch: z.string().min(1).optional(),
  }),
  z.strictObject({
    type: z.literal("worktree"),
    baseRef: z.string().min(1).optional(),
    branch: z.string().min(1).optional(),
    startFromOrigin: z.boolean().optional(),
    repositories: z.array(z.strictObject({ path: z.string().min(1) }))
      .optional(),
  }),
]);

/** A choice of where a new thread works. */
export type WorkspaceStrategy = z.output<typeof WorkspaceStrategySchema>;

/** A value for a `{{name}}` placeholder in a message template. */
export const PromptVariableSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
]);

/** Result of starting a thread. */
export const LaunchResult = z.object({
  threadId: z.string(),
  link: z.string().optional(),
  projectId: z.string().optional(),
  runId: z.string().nullable(),
  status: z.string().nullish(),
});

/** Result of sending a message; a CLI answer to a question names no run. */
export const SendResult = z.object({
  threadId: z.string(),
  link: z.string().optional(),
  runId: z.string().nullish(),
  status: z.string().optional(),
  delivery: z.string().optional(),
});

/** One `t3_thread_wait` slice. */
export const WaitResult = z.object({
  threadId: z.string(),
  runId: z.string().nullable(),
  status: z.string(),
  timedOut: z.boolean(),
  resultRun: z.object({ runId: z.string(), status: z.string() }).optional(),
  output: z.unknown().optional(),
});

/** Outcome printed by `t3 thread ... --wait --json`. */
export const CliWaitResult = z.object({
  threadId: z.string(),
  runId: z.string().nullable(),
  status: z.string(),
  reply: z.string().nullable(),
  error: z.string().nullable(),
  output: z.unknown().optional(),
});

/** Thread fields this extension relies on. */
export const ThreadDetail = z.object({
  threadId: z.string(),
  projectId: z.string(),
  title: z.string(),
  link: z.string().optional(),
  status: z.string(),
  latestRunId: z.string().nullable(),
  pendingRequestCount: z.number(),
  pendingQuestionRequestIds: z.array(z.string()).optional(),
  itemCount: z.number(),
});

/** Timeline entry of a thread. */
export const TimelineItem = z.object({
  type: z.string(),
  status: z.string().optional(),
  position: z.number(),
  itemId: z.string(),
  runId: z.string().nullable(),
  text: z.string().nullable(),
  textTruncated: z.boolean(),
  nextTextOffset: z.number().nullish(),
});

/** One page of a thread. */
export const ReadResult = z.object({
  thread: ThreadDetail,
  items: z.array(TimelineItem),
  hasMore: z.boolean(),
  earlierPosition: z.number().nullish(),
});

/** Output of `t3 thread show --json`. */
export const ThreadShow = z.object({
  thread: ThreadDetail,
  messages: z.array(z.object({
    role: z.string(),
    runId: z.string().nullable(),
    text: z.string(),
  })),
  error: z.string().nullish(),
});
/** Parsed `t3 thread show` output. */
export type ThreadShow = z.output<typeof ThreadShow>;

/** Page of threads. */
export const ThreadListResult = z.object({
  threads: z.array(z.object({
    threadId: z.string(),
    projectId: z.string(),
    title: z.string(),
    link: z.string().optional(),
    status: z.string(),
    latestRunId: z.string().nullable(),
    providerInstanceId: z.string(),
    model: z.string(),
    settled: z.boolean(),
    waitingForInput: z.boolean().optional(),
    updatedAt: z.string(),
  })),
  currentThreadId: z.string().nullish(),
  nextCursor: z.number().nullable(),
  total: z.number(),
});

/** Any JSON object, for results stored as returned. */
export const JsonObject = z.record(z.string(), z.unknown());
/** Parsed JSON object, for records and tool arguments. */
export type JsonRecord = z.output<typeof JsonObject>;
/** Any JSON value crossing a wire or test boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

/** What is known about one thread run. */
export interface RunOutcome {
  threadId: string;
  runId: string | null;
  link: string | null;
  status: string;
  waitingForAnswer: boolean;
  timedOut: boolean;
  pendingRequestIds: string[];
  reply: string | null;
  error: string | null;
  output?: unknown;
}

/** Stored form of a run outcome, shared by every record of one. */
export const RunRecordSchema = z.object({
  threadId: z.string(),
  runId: z.string().nullable(),
  link: z.string().nullable(),
  status: z.string(),
  waitingForAnswer: z.boolean(),
  timedOut: z.boolean(),
  pendingRequestIds: z.array(z.string()),
  reply: z.string().nullable(),
  error: z.string().nullable(),
  output: z.unknown(),
  transport: z.enum(["mcp", "cli"]),
  updatedAt: z.iso.datetime(),
});

/** Structured review an agent returns by default. */
export const ReviewSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  summary: z.string(),
  findings: z.array(z.object({
    severity: z.enum(["critical", "high", "medium", "low", "info"]),
    area: z.string(),
    issue: z.string(),
    suggestion: z.string(),
  })),
});
