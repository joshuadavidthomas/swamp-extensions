// SPDX-License-Identifier: MIT
/** Shapes the app returns and the records Swamp stores. @module */
import { z } from "npm:zod@4";

/** A plain JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** A plain JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;
/** A value that JSON can hold. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

/** Version of the app's HTTP contract this extension speaks. */
export const PROTOCOL_VERSION = 3;

/** Name of this extension, which the app and its Worker carry too. */
export const MADE_BY = "@josh/cloudflare-agents";

/** Path of the app's description of itself. */
export const INFO_PATH = "/v3/info";

/** Agents an app can run, with each one's path segment. */
export const AGENT_PATHS = {
  pi: "pi-agent",
  claude: "claude-agent",
  codex: "codex-agent",
} as const;
/** An agent an app can run. */
export type Provider = keyof typeof AGENT_PATHS;

/**
 * Accept HTTPS without credentials, or plain HTTP that never leaves the
 * machine. Anything else could expose a token.
 */
export function isSafeUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" &&
    /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
}

/** What every response of the app starts with. */
export const EnvelopeSchema = z.object({
  protocol: z.number(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

/** Agents an app is set up to run. */
const ProvidersSchema = z.record(
  z.string(),
  z.object({ defaultModel: z.string() }),
);

/** What an app says about itself. */
export const AppInfoSchema = z.object({
  app: z.string(),
  protocol: z.number(),
  version: z.string(),
  providers: ProvidersSchema,
});
/** What an app says about itself. */
export type AppInfo = z.output<typeof AppInfoSchema>;

/** How hard an agent should think. */
export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
/** How hard an agent should think. */
export type Effort = z.output<typeof EffortSchema>;

const ProviderSchema = z.enum(["pi", "claude", "codex"]);

const count = z.number().int().nonnegative().optional();

/** Token usage, with the field names of `@swamp/agent-runner`. */
export const UsageSchema = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  reasoningOutputTokens: count,
  costUsd: z.number().nonnegative().optional().describe(
    "Estimate from list prices, not a bill. Only some agents and models have one.",
  ),
  numTurns: count,
});

/** Reply to a submission. */
export const SubmitReplySchema = z.object({
  receipt: z.object({
    operationId: z.string(),
    session: z.string(),
    accepted: z.boolean(),
  }),
});
/** Proof that the app stored a prompt. */
export type Receipt = z.output<typeof SubmitReplySchema>["receipt"];

/** Files the agent changed. */
const ChangedFilesSchema = z.array(z.object({
  path: z.string(),
  change: z.enum(["added", "modified", "deleted"]),
}));

/** What became of an operation's code. */
const CodeResultSchema = z.object({
  remote: z.string(),
  startCommit: z.string(),
  branch: z.string().optional().describe(
    "Missing when the agent could only read.",
  ),
  changed: z.boolean().optional().describe(
    "Whether the agent changed anything. Missing when the run failed before that was known.",
  ),
  commit: z.string().optional().describe(
    "The agent's commit on the result branch. Missing when nothing changed.",
  ),
  changedFiles: ChangedFilesSchema.optional().describe(
    "At most 1,000 files.",
  ),
  changedFileCount: count,
});

const outcome = {
  operationId: z.string(),
  session: z.string(),
  model: z.string().optional(),
  usage: UsageSchema.optional(),
  error: z.string().optional(),
  truncated: z.boolean().optional(),
  capacityStop: z.boolean().optional(),
  code: CodeResultSchema.optional(),
};

/** Reply to a read of one operation. */
export const OperationReplySchema = z.object({
  operation: z.discriminatedUnion("status", [
    z.object({ ...outcome, status: z.enum(["queued", "running"]) }),
    z.object({ ...outcome, status: z.literal("done"), text: z.string() }),
    z.object({
      ...outcome,
      status: z.literal("unanswered"),
      reason: z.string(),
    }),
    z.object({
      ...outcome,
      status: z.literal("failed"),
      text: z.string().optional(),
      failure: z.object({
        step: z.string(),
        reason: z.string(),
        message: z.string(),
      }),
    }),
  ]),
});
/** One operation, as the app reports it. */
export type Operation = z.output<typeof OperationReplySchema>["operation"];
/** An operation that will not change by itself. */
export type SettledOperation = Extract<
  Operation,
  { status: "done" | "unanswered" | "failed" }
>;

/** A session's messages, oldest first. */
const MessagesSchema = z.array(z.object({
  id: z.string(),
  role: z.string(),
  text: z.string(),
  operationId: z.string().optional().describe(
    "The operation whose prompt this is.",
  ),
  stopReason: z.string().optional(),
  error: z.string().optional(),
}));

/** Reply to a request for a session's messages. */
export const TranscriptReplySchema = z.object({ messages: MessagesSchema });
/** A session's messages, oldest first. */
export type Messages = z.output<typeof MessagesSchema>;

/** Reply to the deletion of a session. */
export const DeletedReplySchema = z.object({ deleted: z.literal(true) });

/** What is needed to send, resend, and collect one operation. */
export const OperationRecordSchema = z.object({
  name: z.string(),
  operationId: z.string(),
  session: z.string(),
  provider: ProviderSchema,
  url: z.string().describe("App the operation was meant for."),
  prompt: z.string().optional().describe(
    "Missing when a killed process sent it and only the app knows it.",
  ),
  model: z.string().optional(),
  effort: EffortSchema.optional(),
  outputSchema: JsonObject.optional(),
  isReview: z.boolean().optional().describe(
    "true when the answer is recorded as a review.",
  ),
  code: z.object({
    remote: z.string(),
    commit: z.string(),
    branch: z.string().optional(),
  }).optional().describe(
    "The code it works on. The remote's token is never stored.",
  ),
  status: z.enum([
    "recorded",
    "submitted",
    "queued",
    "running",
    "done",
    "unanswered",
    "failed",
    "refused",
    "lost",
  ]).describe(
    "recorded: not confirmed by the app. submitted: the app stored it. failed: its code could not be cloned or pushed, which can be retried. refused: the app rejected it. lost: the app no longer knows it. The rest are as last seen.",
  ),
  reason: z.string().optional().describe(
    "Why it is unanswered, failed, refused, or lost.",
  ),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** A stored operation. */
export type OperationRecord = z.output<typeof OperationRecordSchema>;

/**
 * A finished operation. The first five fields are those of
 * `@swamp/agent-runner`'s `runResult`; fields it has that nothing here can
 * fill, such as `workingDir`, are left out.
 */
export const RunResultSchema = z.object({
  output: z.string().describe(
    "The final answer; empty when unanswered. JSON text when there was an outputSchema.",
  ),
  exitCode: z.number().int().describe(
    "0 when answered and any code is pushed, otherwise 1.",
  ),
  sessionId: z.string(),
  effort: EffortSchema.optional(),
  usage: UsageSchema.extend({ model: z.string().optional() }).optional(),
  capacityStop: z.boolean().optional().describe(
    "true when it ended on a rate limit or an overloaded provider.",
  ),
  name: z.string(),
  operationId: z.string(),
  status: z.enum(["done", "unanswered", "failed"]).describe(
    "failed: the code could not be cloned or pushed. output has the answer if there is one.",
  ),
  reason: z.string().optional().describe("Why it is unanswered or failed."),
  error: z.string().optional().describe(
    "The model provider's last error, or what went wrong with the code.",
  ),
  truncated: z.boolean().optional().describe(
    "true when the answer stopped at the model's output limit.",
  ),
  provider: ProviderSchema,
  model: z.string().optional(),
  code: CodeResultSchema.optional().describe(
    "Set for a run on code: where it started, and where its changes are.",
  ),
  updatedAt: z.iso.datetime(),
});
/** A stored result. */
export type RunResult = z.output<typeof RunResultSchema>;

/** A review, as the agent writes it. */
export const ReviewSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  body: z.string(),
  findings: z.array(z.object({
    severity: z.enum(["critical", "high", "medium", "low"]),
    file: z.string(),
    line: z.number().int().positive().optional(),
    description: z.string(),
    example: z.string().optional(),
    suggestion: z.string().optional(),
  })),
  highestSeverity: z.enum(["critical", "high", "medium", "low", "none"]),
});
/** A review, as the agent writes it. */
export type Review = z.output<typeof ReviewSchema>;

/**
 * A finished review: the fields of `@swamp/agent-runner`'s `reviewResult`, and
 * how the run that made it ended.
 */
export const ReviewResultSchema = RunResultSchema.omit({
  output: true,
  exitCode: true,
}).extend(ReviewSchema.shape);
/** A stored review. */
export type ReviewResult = z.output<typeof ReviewResultSchema>;

/** A session's messages, as last read. */
export const TranscriptSchema = z.object({
  sessionId: z.string(),
  provider: ProviderSchema,
  messages: MessagesSchema,
  updatedAt: z.iso.datetime(),
});

/** A session that was deleted from the app. */
export const SessionSchema = z.object({
  sessionId: z.string(),
  provider: ProviderSchema,
  status: z.literal("deleted"),
  updatedAt: z.iso.datetime(),
});

/** An app on Cloudflare, as last seen. */
export const DeploymentRecordSchema = z.object({
  workerName: z.string(),
  status: z.enum(["deployed", "missing", "foreign", "deleted"]).describe(
    "missing: Cloudflare has no such Worker. foreign: it has one that this behavior did not make.",
  ),
  url: z.string().optional().describe("Address of the app, for a runner."),
  versionId: z.string().optional().describe("Id of the live Worker version."),
  deployedAt: z.iso.datetime().optional(),
  protocol: z.number().optional().describe(
    "Version of the HTTP contract the app answered with.",
  ),
  providers: ProvidersSchema.optional().describe(
    "Agents the app can run, as it says itself.",
  ),
  ready: z.boolean().describe(
    "Whether the live version answered, with the right token and protocol.",
  ),
  problem: z.string().optional().describe("Why it is not ready."),
  updatedAt: z.iso.datetime(),
});
/** A stored deployment. */
export type DeploymentRecord = z.output<typeof DeploymentRecordSchema>;
