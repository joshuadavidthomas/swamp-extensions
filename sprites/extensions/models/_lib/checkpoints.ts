// SPDX-License-Identifier: MIT
/** Sprite checkpoint creation, discovery, and restoration. @module */
import { z } from "npm:zod@4.4.3";
import {
  type Context,
  jsonRequest,
  ndjson,
  type Query,
  request,
  requireComplete,
  responseBytes,
} from "./core.ts";
import { spritePath } from "./sprite.ts";

export const Checkpoint = z.object({
  id: z.string(),
  create_time: z.iso.datetime({ offset: true }),
  comment: z.string().optional(),
  health: z.string().optional(),
  source_id: z.string().optional(),
  is_auto: z.boolean().optional().describe(
    "Whether the checkpoint was taken automatically.",
  ),
  history: z.array(z.string()).optional().describe(
    "Versions this checkpoint descends from; present when reading one checkpoint.",
  ),
});
const CheckpointEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("info"),
    data: z.string().default(""),
    time: z.iso.datetime({ offset: true }),
  }),
  z.object({
    type: z.literal("complete"),
    data: z.string().default(""),
    time: z.iso.datetime({ offset: true }),
  }),
  z.object({
    type: z.literal("error"),
    error: z.string().optional(),
    code: z.string().optional(),
    time: z.iso.datetime({ offset: true }),
  }),
]);
/** The wire also carries keepalives, which clients must ignore. */
const CheckpointStreamEvent = z.discriminatedUnion("type", [
  ...CheckpointEvent.options,
  z.object({ type: z.literal("keepalive") }),
]);
export const CheckpointEvents = z.object({
  events: z.array(CheckpointEvent),
});
export const Checkpoints = z.object({
  checkpoints: z.array(Checkpoint),
});
export const CheckpointHistory = z.object({
  history: z.string(),
  matches: z.array(z.string()).describe(
    "One provider-formatted line per matching checkpoint.",
  ),
});

export type CheckpointCreatePayload = { comment?: string };

export async function checkpointStream(
  ctx: Context,
  path: string,
  json?: CheckpointCreatePayload,
): Promise<z.input<typeof CheckpointEvents>> {
  const received = await ndjson(
    ctx,
    "POST",
    path,
    CheckpointStreamEvent,
    { json },
  );
  const events = received.filter((event) => event.type !== "keepalive");
  return { events: requireComplete(events, path) };
}

/** List checkpoints; the API answers null when there are none. */
export async function listCheckpoints(
  ctx: Context,
  spriteName: string,
  query: Query = {},
): Promise<z.output<typeof Checkpoint>[]> {
  return await jsonRequest(
    ctx,
    "GET",
    spritePath(spriteName, "/checkpoints"),
    z.array(Checkpoint).nullable(),
    { query },
  ) ?? [];
}

/** Find checkpoints descending from a version; this listing is plain text, not JSON. */
export async function checkpointHistory(
  ctx: Context,
  spriteName: string,
  history: string,
): Promise<z.output<typeof CheckpointHistory>> {
  const response = await request(
    ctx,
    "GET",
    spritePath(spriteName, "/checkpoints"),
    { query: { history } },
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    await responseBytes(response, ctx.globalArgs.maxResponseBytes),
  );
  return {
    history,
    matches: text.split("\n").map((line) => line.trim()).filter(Boolean),
  };
}

/**
 * Create a checkpoint and identify it. The stream carries progress text, not the new ID, so
 * take the newest checkpoint that was not listed before. Unhealthy ones are listed too:
 * otherwise a new checkpoint that failed its health check would be mistaken for an older
 * one. A checkpoint someone else creates at the same moment could still win.
 */
export async function createCheckpoint(
  ctx: Context,
  spriteName: string,
  json: CheckpointCreatePayload,
): Promise<{
  events: z.input<typeof CheckpointEvents>;
  checkpoint: z.output<typeof Checkpoint>;
}> {
  const query = { includeUnhealthy: true };
  const before = new Set(
    (await listCheckpoints(ctx, spriteName, query)).map(({ id }) => id),
  );
  const events = await checkpointStream(
    ctx,
    spritePath(spriteName, "/checkpoint"),
    json,
  );
  const created = (await listCheckpoints(ctx, spriteName, query)).filter(
    ({ id }) => !before.has(id),
  );
  const checkpoint = created.reduce<z.output<typeof Checkpoint> | undefined>(
    (latest, candidate) =>
      !latest ||
        Date.parse(candidate.create_time) > Date.parse(latest.create_time)
        ? candidate
        : latest,
    undefined,
  );
  if (!checkpoint) {
    throw new Error(
      "Checkpoint creation completed but no new checkpoint was listed.",
    );
  }
  return { events, checkpoint };
}
