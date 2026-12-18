// SPDX-License-Identifier: MIT
/** The app's HTTP contract. @module */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
/** Longest life of one container, whatever a launch asks for. */
export const MAX_LIFETIME_MS = 21_600_000;
export const MAX_BODY_BYTES = 65_536;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Fields that a route adds to the response envelope. */
export type ReplyBody =
  | { error: { code: string; message: string } }
  | {
    app: string;
    swampVersion: string;
    codexVersion: string;
    claudeVersion: string;
    maxWorkers: number;
    activeWorkers: number;
  }
  | { launches: LaunchState[] }
  | { launch: LaunchState }
  | { accepted: boolean; launch: LaunchState };

export const reply = (body: ReplyBody, status = 200): Response =>
  Response.json({ protocol: PROTOCOL_VERSION, ...body }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

export function failure(error: Error): Response {
  const known = error instanceof ApiError;
  // Its message could hold part of a request, and requests hold tokens.
  if (!known) console.error("unexpected error", error.name);
  const { status, code, message } = known
    ? error
    : new ApiError(500, "internal_error", "The app failed.");
  return reply({ error: { code, message } }, status);
}

/** A launch or worker id; also the name of the worker's Durable Object. */
export const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

/** Only encrypted addresses, or this machine as a local container sees it. */
export function isSafeServeUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) {
    return false;
  }
  return url.protocol === "wss:" ||
    (url.protocol === "ws:" && url.hostname === "host.docker.internal");
}

const Secret = z.string().regex(/^[\x21-\x7e]{16,4096}$/);

/** What a launch asks for, without its secrets. The app stores this. */
export const SpecSchema = z.strictObject({
  /** What the launch is called in Swamp, to tell launches apart here. */
  name: IdSchema,
  serveUrl: z.string().max(2048).refine(isSafeServeUrl),
  instance: z.enum([
    "basic",
    "standard-1",
    "standard-2",
    "standard-3",
    "standard-4",
  ]),
  maxDispatches: z.int().min(1).max(1000),
  idleTimeoutMs: z.int().min(10_000).max(MAX_LIFETIME_MS),
  lifetimeMs: z.int().min(10_000).max(MAX_LIFETIME_MS),
});
export type Spec = z.output<typeof SpecSchema>;

/** The tokens one worker needs. They go to its container and are not stored. */
const WorkerSecretsSchema = z.strictObject({
  id: IdSchema,
  workerToken: Secret,
  serverToken: Secret,
});
export type WorkerSecrets = z.output<typeof WorkerSecretsSchema>;

export const LaunchRequestSchema = z.strictObject({
  spec: SpecSchema,
  workers: z.array(WorkerSecretsSchema).min(1).max(50),
  /** Headers for serve, one `Name: value` per line. */
  serveHeaders: z.string().max(8192).regex(/^[\x20-\x7e\n]*$/).optional(),
});
export type LaunchRequest = z.output<typeof LaunchRequestSchema>;

/** Why a container ended. */
export type Reason =
  | "finished"
  | "stopped"
  | "expired"
  | "start_failed"
  | "failed"
  | "lost"
  | StartupReason;

/** Why a worker never connected; see `exits.ts`. */
export type StartupReason =
  | "not_isolated"
  | "serve_unreachable"
  | "not_a_serve"
  | "serve_without_auth"
  | "serve_behind_login"
  | "token_refused"
  | "label_conflict"
  | "protocol_mismatch"
  | "not_enrolled";

export interface WorkerState {
  id: string;
  state: "starting" | "running" | "stopping" | "ended";
  reason?: Reason;
  exitCode?: number;
  detail?: string;
  endedAt?: string;
}

export interface LaunchState {
  id: string;
  /** Missing for a launch that was stopped before the app heard of it. */
  spec?: Spec;
  createdAt: string;
  /** When the last container is destroyed at the latest. */
  deadline?: string;
  /** No container is left, and none can start under this id again. */
  over: boolean;
  workers: WorkerState[];
}
