// SPDX-License-Identifier: MIT
/** The app's HTTP contract, which the swamp `runner` behavior speaks. @module */
import { z } from "zod";

/**
 * Raise this with any change an older runner could misread, and change the
 * path prefix with it. Every JSON response carries it.
 */
export const PROTOCOL_VERSION = 3;

/** Path of the app info route. */
export const INFO_PATH = "/v3/info";
/** Prefix of every agent route: `/v3/agents/<agent>/<session>/...`. */
export const AGENTS_PREFIX = "v3/agents";

/** Longest a read may wait before it answers, so no request is held for long. */
export const MAX_WAIT_MS = 25_000;
/** Largest request body: an object's SQLite row holds at most 2 MB. */
export const MAX_REQUEST_BYTES = 1_048_576;

/** Session and operation ids: safe in a URL path without encoding. */
export const IdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

/** A token for a Git remote: printable, so it fits in a header. */
const GitTokenSchema = z.string().regex(/^[\x21-\x7e]{8,4096}$/);

/**
 * A branch name that every Git host takes: letters, digits, and `._/-`, and
 * none of the sequences Git forbids.
 */
const BranchSchema = z.string().max(200).regex(
  /^(?!refs\/|HEAD$)(?!.*(\.\.|\/\/|\/\.|\.lock(\/|$)))[A-Za-z0-9][A-Za-z0-9._/-]*(?<![./])$/,
);

/** The code an operation works on, and where its changes go. */
export const CodeSchema = z.strictObject({
  /** Address of any Git repository over HTTPS. */
  remote: z.string().min(1).max(2048),
  token: GitTokenSchema,
  /** Full id of the commit to start from. */
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  /**
   * Result branch. The app makes it, or moves it on from `commit`. Without one
   * the agent only reads: its tools cannot change a file, and nothing is ever
   * pushed.
   */
  branch: BranchSchema.optional(),
});
export type CodeSource = z.output<typeof CodeSchema>;

/** Body of `POST .../operations`. */
export const SubmitSchema = z.strictObject({
  operationId: IdSchema,
  prompt: z.string().min(1),
  model: z.string().max(256).regex(/^[A-Za-z0-9@][^\s\p{Cc}]*$/u).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  /** JSON Schema that the answer must match. */
  outputSchema: z.record(z.string(), z.json()).optional(),
  code: CodeSchema.optional(),
});
export type SubmitRequest = z.output<typeof SubmitSchema>;

/** Body of `POST .../operations/<operationId>/retry`. */
export const RetrySchema = z.strictObject({ token: GitTokenSchema });

/** Query of `GET .../operations/<operationId>`. */
export const WaitSchema = z.coerce.number().int().min(0).max(MAX_WAIT_MS);

/** Returned once a submission is stored, before the model runs. */
export interface Receipt {
  operationId: string;
  session: string;
  /** False when this operation was already submitted. */
  accepted: boolean;
}

/**
 * Tokens an operation used, named as in `@swamp/agent-runner`. What an agent
 * does not report is left out.
 */
export interface Usage {
  /** Without what came from a cache. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
  numTurns?: number;
}

/** How an agent ended an operation. */
export interface Outcome {
  status: "done" | "unanswered";
  /** The final answer. */
  text?: string;
  /**
   * Why there is no answer: `aborted`, `container_lost`, or another word of the
   * SDK's. `error` says more if the agent did.
   */
  reason?: string;
  model?: string;
  usage?: Usage;
  /** The last error of an unanswered operation, in the provider's words. */
  error?: string;
  /** The model stopped at its output limit, so the answer is cut off. */
  truncated?: boolean;
  /** The operation ended on a rate limit or an overloaded provider. */
  capacityStop?: boolean;
}

/** A file the agent changed. */
export interface ChangedFile {
  path: string;
  change: "added" | "modified" | "deleted";
}

/** Most files a result lists. `changedFileCount` counts them all. */
export const MAX_CHANGED_FILES = 1_000;

/** How an operation's code work goes, and what came of it. */
export interface CodeState {
  remote: string;
  startCommit: string;
  /** Missing when the agent only reads. */
  branch?: string;
  /** Only while it is unfinished. */
  phase?: "cloning" | "working" | "pushing";
  /** This and the rest are set once the agent's work is committed. */
  changed?: boolean;
  /** The commit on the result branch; missing when nothing changed. */
  commit?: string;
  changedFiles?: ChangedFile[];
  changedFileCount?: number;
}

/** Why code could not be cloned, committed, or pushed. */
export type Failure = {
  step: "clone" | "run" | "commit" | "push";
  reason:
    | "failed"
    | "too_large"
    | "commit_not_found"
    | "branch_exists"
    | "token_refused"
    /** The token is gone, so it has to be sent again. */
    | "token_missing"
    /** The container is gone, and the agent's changes with it. */
    | "workspace_lost"
    /** The app was stopped in the middle and could not go on. */
    | "interrupted";
  message: string;
};

/** One operation's state. An unknown one is a 404 `operation_not_found`. */
export interface Operation extends Omit<Outcome, "status"> {
  operationId: string;
  session: string;
  /**
   * `failed`: the code could not be cloned, committed, or pushed. The operation
   * still has its answer if the agent gave one, and a retry does only the rest.
   */
  status: "queued" | "running" | "done" | "unanswered" | "failed";
  code?: CodeState;
  failure?: Failure;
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

/** The agents an app can have. */
export type Provider = "pi" | "claude" | "codex";

export interface ProviderInfo {
  /** Model of a session that names none. */
  defaultModel: string;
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
  /** Id of the Worker version that answers. */
  version?: string;
  /** The agents that this app runs. */
  providers?: Partial<Record<Provider, ProviderInfo>>;
  /** Set once a session is deleted. */
  deleted?: boolean;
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
