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
export const PROTOCOL_VERSION = 1;
/** Longest life of a container that the app accepts. */
export const MAX_LIFETIME_MS = 21_600_000;
/** What the app calls itself. `delete` and `deploy` touch no other Worker. */
export const APP = "@josh/cloudflare-swamp-worker";

/** Container sizes that are large enough for a worker with an agent. */
export const INSTANCES = [
  "basic",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
] as const;

/** An address without credentials, query, or fragment. */
function plainUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  return !url || url.username || url.password || url.search || url.hash
    ? undefined
    : url;
}

/**
 * Accept HTTPS without credentials, or plain HTTP that never leaves the
 * machine. Anything else could expose a token.
 */
export function isSafeUrl(value: string): boolean {
  const url = plainUrl(value);
  return url?.protocol === "https:" || (url?.protocol === "http:" &&
    /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname));
}

/** The same for serve's address. Docker's name for this machine is local too. */
export function isSafeServeUrl(value: string): boolean {
  const url = plainUrl(value);
  return url?.protocol === "wss:" ||
    (url?.protocol === "ws:" && url.hostname === "host.docker.internal");
}

/** What every response of the app starts with. */
export const EnvelopeSchema = z.object({
  protocol: z.number(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

/** Reply of `GET /v1/info`. */
export const InfoSchema = z.object({
  app: z.literal(APP),
  swampVersion: z.string(),
  codexVersion: z.string(),
  claudeVersion: z.string(),
  maxWorkers: z.number().int(),
  activeWorkers: z.number().int(),
});
/** What is deployed. */
export type Info = z.output<typeof InfoSchema>;

/** What a launch asks for, without its secrets. */
export const SpecSchema = z.object({
  name: z.string(),
  serveUrl: z.string(),
  instance: z.enum(INSTANCES),
  maxDispatches: z.number().int(),
  idleTimeoutMs: z.number().int(),
  lifetimeMs: z.number().int(),
});
/** What a launch asks for, without its secrets. */
export type Spec = z.output<typeof SpecSchema>;

const WorkerStateSchema = z.object({
  id: z.string(),
  state: z.enum(["starting", "running", "stopping", "ended"]),
  reason: z.string().optional().describe("Why the container ended."),
  exitCode: z.number().int().optional(),
  detail: z.string().optional(),
  endedAt: z.string().optional(),
});
/** How one container is. */
export type WorkerState = z.output<typeof WorkerStateSchema>;

const LaunchStateSchema = z.object({
  id: z.string(),
  spec: SpecSchema.optional(),
  createdAt: z.string(),
  deadline: z.string().optional(),
  over: z.boolean(),
  workers: z.array(WorkerStateSchema),
});
/** A launch, as the app reports it. */
export type LaunchState = z.output<typeof LaunchStateSchema>;

/** Reply about one launch. */
export const LaunchReplySchema = z.object({ launch: LaunchStateSchema });
/** Reply about several launches. */
export const LaunchesReplySchema = z.object({
  launches: z.array(LaunchStateSchema),
});

/** A launch, as Swamp stores it. */
export const LaunchRecordSchema = z.object({
  name: z.string(),
  launchId: z.string(),
  url: z.string().describe("App that runs it."),
  status: z.enum(["running", "stopped", "failed"]).describe(
    "As last seen. Workers also end on their own, which is not recorded here; status asks the app.",
  ),
  error: z.string().optional().describe("Why it failed."),
  workers: z.array(WorkerStateSchema),
  labels: z.record(z.string(), z.string()).describe(
    "Labels that a step can ask for to run on these workers.",
  ),
  deadline: z.string().optional().describe(
    "When Cloudflare destroys the containers at the latest.",
  ),
  swampVersion: z.string(),
  codexVersion: z.string().describe(
    "The only Codex version that agent-runner can use on these workers.",
  ),
  claudeVersion: z.string().describe(
    "The only Claude Code version that agent-runner can use on these workers.",
  ),
  createdAt: z.string(),
  updatedAt: z.iso.datetime(),
});
/** A stored launch. */
export type LaunchRecord = z.output<typeof LaunchRecordSchema>;

/** The deployed app, as Swamp stores it. */
export const DeploymentSchema = z.object({
  appName: z.string(),
  url: z.string(),
  status: z.enum(["deployed", "deleted"]),
  swampVersion: z.string(),
  codexVersion: z.string(),
  claudeVersion: z.string(),
  maxWorkers: z.number().int(),
  versionId: z.string().optional().describe("Cloudflare's id of the version."),
  updatedAt: z.iso.datetime(),
});
/** The deployed app, as Swamp stores it. */
export type Deployment = z.output<typeof DeploymentSchema>;

/** What the app runs now. */
export const StatusSchema = InfoSchema.extend({
  url: z.string(),
  launches: z.array(LaunchStateSchema),
  updatedAt: z.iso.datetime(),
});
