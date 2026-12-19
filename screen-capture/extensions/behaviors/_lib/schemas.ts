// SPDX-License-Identifier: MIT
/** Shared Zod schemas for the screen capture records. @module */
import { z } from "npm:zod@4.6.7";

/** Any JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** Parsed JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;

/** Settings of one screen definition. */
export interface ScreenGlobalArgs {
  dir: string;
  app: string;
  everySeconds: number;
  changedShare: number;
  settledShare: number;
  minGapSeconds: number;
  maxFrames: number;
  format: "jpeg" | "png";
  maxWidth: number;
  keepAll: boolean;
}

/** A small grayscale grid: `data` is its bytes, base64. */
export const ThumbnailRecord = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  data: z.string().min(1),
});
/** Parsed thumbnail record. */
export type ThumbnailRecord = z.output<typeof ThumbnailRecord>;

/** One frame a tick kept. Raw (`keepAll`) ticks also hold each sample's thumbnail, so a replay needs no images. */
export const KeptFrame = z.object({
  capturedAt: z.iso.datetime(),
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  diffScore: z.number().min(0).max(1),
  thumbnail: ThumbnailRecord.optional(),
});
/** Parsed kept frame. */
export type KeptFrame = z.output<typeof KeptFrame>;

/** A frame that changed but whose next sample has not arrived yet; its file is already saved. */
export const PendingFrame = z.object({
  capturedAt: z.iso.datetime(),
  path: z.string().min(1),
  diffScore: z.number().min(0).max(1),
  thumbnail: ThumbnailRecord,
});
/** Parsed pending frame. */
export type PendingFrame = z.output<typeof PendingFrame>;

/** Stored `tick-<meetingId>-<time>` record: one burst of captures. */
export const TickRecord = z.object({
  meetingId: z.string().min(1),
  status: z.enum(["captured", "no-window"]),
  windowTitle: z.string().nullable(),
  samplesTaken: z.number().int().nonnegative(),
  kept: z.array(KeptFrame),
  /** The last sample's thumbnail, which the next tick compares its first sample with. */
  lastThumbnail: ThumbnailRecord.nullable(),
  /** The last kept frame's time and thumbnail: what the next change is measured against. */
  lastKept: z.object({
    capturedAt: z.iso.datetime(),
    thumbnail: ThumbnailRecord,
  }).nullable(),
  /** Set when the burst ended on a changed sample that still has to settle. */
  pending: PendingFrame.nullable(),
  totalKeptSoFar: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
});
/** Parsed tick record. */
export type TickRecord = z.output<typeof TickRecord>;

/** One kept frame placed on the meeting's clock. */
export const MeetingFrame = z.object({
  offsetMs: z.number().int(),
  /** The offset as mm:ss, or h:mm:ss from an hour on. */
  clock: z.string().min(1),
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Parsed meeting frame. */
export type MeetingFrame = z.output<typeof MeetingFrame>;

/** Stored `frames-<meetingId>` record. */
export const FramesRecord = z.object({
  meetingId: z.string().min(1),
  frames: z.array(MeetingFrame),
  count: z.number().int().nonnegative(),
  /** Frames left out: outside the meeting, or whose file is gone. */
  droppedOutside: z.number().int().nonnegative(),
  droppedMissing: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
});
/** Parsed frames record. */
export type FramesRecord = z.output<typeof FramesRecord>;

/** Stored `pruned` record. */
export const PrunedRecord = z.object({
  removedDirs: z.array(z.string()),
  removedFiles: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
});
/** Parsed pruned record. */
export type PrunedRecord = z.output<typeof PrunedRecord>;

/** Stored `replay-<meetingId>` record: what this definition's thresholds would keep from raw samples. */
export const ReplayRecord = z.object({
  meetingId: z.string().min(1),
  samples: z.number().int().nonnegative(),
  policy: z.object({
    changedShare: z.number(),
    settledShare: z.number(),
    minGapSeconds: z.number(),
    maxFrames: z.number().int(),
  }),
  kept: z.array(z.object({
    offsetMs: z.number().int(),
    diffScore: z.number().min(0).max(1),
  })),
  updatedAt: z.iso.datetime(),
});
/** Parsed replay record. */
export type ReplayRecord = z.output<typeof ReplayRecord>;
