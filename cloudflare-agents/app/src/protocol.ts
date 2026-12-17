// SPDX-License-Identifier: MIT
/** The app's HTTP contract, which the swamp `runner` behavior speaks. @module */
import { z } from "zod";

/**
 * Raise this with any change an older runner could misread, and change the
 * path prefix with it. Every JSON response carries it.
 */
export const PROTOCOL_VERSION = 1;

/** Path of the app info route. */
export const INFO_PATH = "/v1/info";
/** Prefix of every agent route: `/v1/agents/<agent>/<session>/...`. */
export const AGENTS_PREFIX = "v1/agents";

/** Longest a read may wait before it answers, so no request is held for long. */
export const MAX_WAIT_MS = 25_000;
/** Largest request body: an object's SQLite row holds at most 2 MB. */
export const MAX_REQUEST_BYTES = 1_048_576;

/** Session and operation ids: safe in a URL path without encoding. */
export const IdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

/** Body of `POST .../operations`. */
export const SubmitSchema = z.strictObject({
  operationId: IdSchema,
  prompt: z.string().min(1),
  model: z.string().min(1).max(256).optional(),
});
export type SubmitRequest = z.output<typeof SubmitSchema>;

/** Query of `GET .../operations/<operationId>`. */
export const WaitSchema = z.coerce.number().int().min(0).max(MAX_WAIT_MS);

/** Returned once a submission is stored, before the model runs. */
export interface Receipt {
  operationId: string;
  session: string;
  /** False when this operation was already submitted. */
  accepted: boolean;
}

/** Tokens an operation used, named as in `@swamp/agent-runner`. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
  numTurns: number;
}

/** What a harness can say about an operation beyond its outcome. */
export interface OperationDetails {
  model?: string;
  usage?: Usage;
  /** The last error of an unanswered operation, in the provider's words. */
  error?: string;
  /** The model stopped at its output limit, so the answer is cut off. */
  truncated?: boolean;
  /** The operation ended on a rate limit or an overloaded provider. */
  capacityStop?: boolean;
}

/** One operation's state. An unknown one is a 404 `operation_not_found`. */
export interface Operation extends OperationDetails {
  operationId: string;
  session: string;
  status: "queued" | "running" | "done" | "unanswered";
  /** Why an unanswered operation ended, in the harness's words. */
  reason?: string;
  /** The final answer of a `done` operation. */
  text?: string;
}

/** One transcript message. */
export interface TranscriptMessage {
  id: string;
  role: string;
  text: string;
  /** The operation whose prompt this is. */
  operationId?: string;
  stopReason?: string;
  error?: string;
}

/** A failure with a stable code, sent as JSON. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What a response can hold. Fields that are undefined are left out of it. */
export interface ReplyBody {
  app?: string;
  providers?: { pi: { defaultModel: string } };
  receipt?: Receipt;
  operation?: Operation;
  messages?: TranscriptMessage[];
  error?: { code: string; message: string };
}

/** Build a JSON response that names the protocol. */
export function reply(
  body: ReplyBody,
  init?: ResponseInit,
): Response {
  const response = Response.json(
    { protocol: PROTOCOL_VERSION, ...body },
    init,
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** Turn a failure into a response, keeping unexpected ones out of the reply. */
export function failure(cause: unknown): Response {
  if (!(cause instanceof ApiError)) console.error("Request failed", cause);
  const known = cause instanceof ApiError
    ? cause
    : new ApiError(500, "internal_error", "The app failed. See its logs.");
  return reply(
    { error: { code: known.code, message: known.message } },
    { status: known.status },
  );
}
