// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import {
  foldersToPrune,
  offsetClock,
  placeFrames,
  replayTicks,
} from "./frames.ts";
import { encodeThumb } from "./thumbs.ts";
import { globals, slide } from "./test_support.ts";
import { policyOf } from "./capture.ts";
import type { TickRecord } from "./schemas.ts";

const START = 1_766_000_000_000;
const tickOf = (kept: TickRecord["kept"]): TickRecord => ({
  meetingId: "1-1",
  status: "captured",
  windowTitle: "w",
  samplesTaken: kept.length,
  kept,
  lastThumbnail: null,
  lastKept: null,
  pending: null,
  totalKeptSoFar: kept.length,
  updatedAt: new Date(START).toISOString(),
});
const frame = (offsetMs: number, path = `/f/${offsetMs}.jpg`) => ({
  capturedAt: new Date(START + offsetMs).toISOString(),
  path,
  sha256: "c".repeat(64),
  diffScore: 0.5,
});

Deno.test("offsets read as mm:ss, then h:mm:ss, and never below zero", () => {
  assertEquals(offsetClock(0), "00:00");
  assertEquals(offsetClock(-4000), "00:00");
  assertEquals(offsetClock(125_900), "02:05");
  assertEquals(offsetClock(3_725_000), "1:02:05");
});

Deno.test("frames are placed, sorted, deduplicated, and trimmed to the meeting with five seconds of slack", () => {
  const ticks = [
    tickOf([frame(90_000), frame(-5_000), frame(-5_001)]),
    tickOf([frame(90_000), frame(30_000), frame(605_000), frame(605_001)]),
  ];
  const placed = placeFrames(ticks, {
    startedAtMs: START,
    durationMs: 600_000,
  });
  assertEquals(placed.frames.map((item) => item.offsetMs), [
    -5_000,
    30_000,
    90_000,
    605_000,
  ]);
  assertEquals(placed.droppedOutside, 2);
});

Deno.test("without a known duration nothing is dropped for being late", () => {
  const placed = placeFrames([tickOf([frame(99_999_999)])], {
    startedAtMs: START,
  });
  assertEquals(placed.frames.length, 1);
});

Deno.test("folders to prune: done meetings, and anything older than the age limit", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const folders = [
    { name: "1-1", newestMs: now },
    { name: "2-2", newestMs: now - 31 * day },
    { name: "3-3", newestMs: now - 29 * day },
  ];
  assertEquals(
    foldersToPrune(folders, {
      doneMeetingIds: ["1-1"],
      maxAgeDays: 30,
      nowMs: now,
    }),
    ["1-1", "2-2"],
  );
  assertEquals(
    foldersToPrune(folders, { doneMeetingIds: [], maxAgeDays: 30, nowMs: now }),
    ["2-2"],
  );
});

Deno.test("replayTicks ignores samples without thumbnails and reports offsets", () => {
  const raw = (offsetMs: number, share: number) => ({
    ...frame(offsetMs),
    thumbnail: encodeThumb(slide(share)),
  });
  const ticks = [
    tickOf([raw(10_000, 0.3), raw(5_000, 0.3), raw(0, 0.3), frame(2_000)]),
    tickOf([raw(15_000, 0.8), raw(20_000, 0.8)]),
  ];
  const record = replayTicks(
    ticks,
    START,
    policyOf(globals()),
    "1-1",
    "2026-12-18T10:00:00.000Z",
  );
  assertEquals(record.samples, 5);
  assertEquals(record.kept.map((item) => item.offsetMs), [0, 15_000]);
  assertEquals(record.policy.changedShare, 0.2);
});
