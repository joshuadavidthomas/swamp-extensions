// SPDX-License-Identifier: MIT
/**
 * Putting kept frames on the meeting's clock, and the rules for pruning and
 * replaying. All pure; the behavior does the file work.
 *
 * @module
 */
import { type KeepPolicy, replayKeepRule } from "./keep.ts";
import type { MeetingFrame, ReplayRecord, TickRecord } from "./schemas.ts";
import { decodeThumb } from "./thumbs.ts";

/** Frames this far before the meeting's start are kept: Hex starts a few seconds after the window opens. */
export const START_SLACK_MS = 5_000;
/** Frames this far past the meeting's end are kept. */
export const END_SLACK_MS = 5_000;

/** An offset as mm:ss, or h:mm:ss from an hour on; before the start reads 00:00. */
export function offsetClock(offsetMs: number): string {
  const total = Math.floor(Math.max(offsetMs, 0) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const two = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${hours}:${two(minutes)}:${two(seconds)}`
    : `${two(minutes)}:${two(seconds)}`;
}

/** What `placeFrames` found. */
export interface Placed {
  frames: MeetingFrame[];
  droppedOutside: number;
}

/**
 * Every frame the meeting's ticks kept, as an offset from `startedAtMs`, sorted
 * by offset. A frame earlier than `START_SLACK_MS` before the start, or later
 * than `END_SLACK_MS` after `startedAtMs + durationMs` (when the duration is
 * known), is dropped. A frame two ticks both list is counted once.
 */
export function placeFrames(
  ticks: TickRecord[],
  window: { startedAtMs: number; durationMs?: number },
): Placed {
  const seen = new Set<string>();
  const frames: MeetingFrame[] = [];
  let droppedOutside = 0;
  for (const tick of ticks) {
    for (const frame of tick.kept) {
      if (seen.has(frame.path)) continue;
      seen.add(frame.path);
      const offsetMs = Date.parse(frame.capturedAt) - window.startedAtMs;
      const late = window.durationMs !== undefined &&
        offsetMs > window.durationMs + END_SLACK_MS;
      if (offsetMs < -START_SLACK_MS || late) {
        droppedOutside += 1;
        continue;
      }
      frames.push({
        offsetMs,
        clock: offsetClock(offsetMs),
        path: frame.path,
        sha256: frame.sha256,
      });
    }
  }
  frames.sort((a, b) => a.offsetMs - b.offsetMs);
  return { frames, droppedOutside };
}

/** A capture folder's name and when its newest file changed. */
export interface FrameFolder {
  name: string;
  newestMs: number;
}

/** What `prune` is asked to remove. */
export interface PruneRequest {
  doneMeetingIds: string[];
  maxAgeDays: number;
  nowMs: number;
}

/** The folders to delete: those of finished meetings, and any whose newest file is older than `maxAgeDays`. */
export function foldersToPrune(
  folders: FrameFolder[],
  request: PruneRequest,
): string[] {
  const done = new Set(request.doneMeetingIds);
  const cutoff = request.nowMs - request.maxAgeDays * 86_400_000;
  return folders.filter((folder) =>
    done.has(folder.name) || folder.newestMs < cutoff
  ).map((folder) => folder.name);
}

/**
 * What a definition's thresholds would keep from one meeting's raw samples (the
 * kept entries of `keepAll` ticks, which carry thumbnails). Samples without a
 * thumbnail are ignored.
 */
export function replayTicks(
  ticks: TickRecord[],
  startedAtMs: number,
  policy: KeepPolicy,
  meetingId: string,
  updatedAt: string,
): ReplayRecord {
  const samples = ticks
    .flatMap((tick) => tick.kept)
    .flatMap((frame) =>
      frame.thumbnail
        ? [{
          atMs: Date.parse(frame.capturedAt),
          thumb: decodeThumb(frame.thumbnail),
        }]
        : []
    )
    .sort((a, b) => a.atMs - b.atMs);
  // Replay is the rule as it runs live, so the raw run's own keepAll is switched off.
  const replayed = replayKeepRule(samples, { ...policy, keepAll: false });
  return {
    meetingId,
    samples: replayed.samples,
    policy: {
      changedShare: policy.changedShare,
      settledShare: policy.settledShare,
      minGapSeconds: policy.minGapSeconds,
      maxFrames: policy.maxFrames,
    },
    kept: replayed.kept.map((item) => ({
      offsetMs: item.atMs - startedAtMs,
      diffScore: item.diffScore,
    })),
    updatedAt,
  };
}
