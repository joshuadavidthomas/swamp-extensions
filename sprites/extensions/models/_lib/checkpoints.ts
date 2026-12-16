// SPDX-License-Identifier: MIT
/** Sprite checkpoint creation, discovery, and restoration. @module */
import { z } from "npm:zod@4.4.3";
import { type Context, jsonRequest, ndjson, requireComplete } from "./core.ts";
import { spritePath } from "./sprite.ts";

export const Checkpoint = z.object({
  id: z.string(),
  create_time: z.iso.datetime({ offset: true }),
  comment: z.string().optional(),
  health: z.string().optional(),
  source_id: z.string().optional(),
});
const CheckpointEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("info"),
    data: z.string(),
    time: z.iso.datetime({ offset: true }),
  }),
  z.object({
    type: z.literal("complete"),
    data: z.string(),
    time: z.iso.datetime({ offset: true }),
  }),
  z.object({
    type: z.literal("error"),
    error: z.string(),
    time: z.iso.datetime({ offset: true }),
  }),
]);
export const CheckpointEvents = z.object({
  events: z.array(CheckpointEvent),
});
export const Checkpoints = z.object({
  checkpoints: z.array(Checkpoint),
});

export type CheckpointCreatePayload = { comment?: string };

export async function checkpointStream(
  ctx: Context,
  path: string,
  json?: CheckpointCreatePayload,
): Promise<z.input<typeof CheckpointEvents>> {
  const events = await ndjson(
    ctx,
    "POST",
    path,
    CheckpointEvent,
    { json },
  );
  return { events: requireComplete(events, path) };
}

/** Read listed checkpoints and return the newest by create_time. */
export async function newestCheckpoint(
  ctx: Context,
  spriteName: string,
): Promise<z.output<typeof Checkpoint>> {
  const checkpoints = await jsonRequest(
    ctx,
    "GET",
    spritePath(spriteName, "/checkpoints"),
    z.array(Checkpoint),
  );
  const newest = checkpoints.reduce<z.output<typeof Checkpoint> | undefined>(
    (latest, candidate) =>
      !latest ||
        Date.parse(candidate.create_time) > Date.parse(latest.create_time)
        ? candidate
        : latest,
    undefined,
  );
  if (!newest) {
    throw new Error(
      "Checkpoint creation completed but no checkpoint was listed.",
    );
  }
  return newest;
}
