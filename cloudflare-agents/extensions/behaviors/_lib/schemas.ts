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
export const PROTOCOL_VERSION = 2;

/** Agents an app can run, with each one's path segment. */
export const AGENT_PATHS = { pi: "pi-agent" } as const;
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

const count = z.number().int().nonnegative().optional();

/** Token usage, with the field names of `@swamp/agent-runner`. */
export const UsageSchema = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  reasoningOutputTokens: count,
  costUsd: z.number().nonnegative().optional().describe(
    "Estimate from the model catalog's prices, not a bill.",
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
  branch: z.string(),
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

/** What is needed to send, resend, and collect one operation. */
export const OperationRecordSchema = z.object({
  name: z.string(),
  operationId: z.string(),
  session: z.string(),
  provider: z.enum(["pi"]),
  url: z.string().describe("App the operation was meant for."),
  prompt: z.string().optional().describe(
    "Missing when a killed process sent it and only the app knows it.",
  ),
  model: z.string().optional(),
  code: z.object({
    remote: z.string(),
    commit: z.string(),
    branch: z.string(),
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
  output: z.string().describe("The final answer; empty when unanswered."),
  exitCode: z.number().int().describe(
    "0 when answered and any code is pushed, otherwise 1.",
  ),
  sessionId: z.string(),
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
  provider: z.enum(["pi"]),
  model: z.string().optional(),
  code: CodeResultSchema.optional().describe(
    "Set for a run on code: where it started, and where its changes are.",
  ),
  updatedAt: z.iso.datetime(),
});
/** A stored result. */
export type RunResult = z.output<typeof RunResultSchema>;
