// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import {
  advance,
  emptyKeepState,
  type KeepPolicy,
  replayKeepRule,
} from "./_lib/keep.ts";
import { changedShare } from "./_lib/thumbs.ts";
import { grid, slide } from "./_lib/test_support.ts";

const POLICY: KeepPolicy = {
  changedShare: 0.2,
  settledShare: 0.05,
  minGapSeconds: 15,
  maxFrames: 120,
  keepAll: false,
};

const at = (seconds: number) => 1_000_000 + seconds * 1000;
const sample = (seconds: number, share: number) => ({
  atMs: at(seconds),
  thumb: slide(share),
});
const keptAt = (
  samples: { atMs: number; thumb: ReturnType<typeof slide> }[],
  policy = POLICY,
) =>
  replayKeepRule(samples, policy).kept.map((item) =>
    (item.atMs - at(0)) / 1000
  );

Deno.test("a slide that changes and then holds still is kept once", () => {
  // Slide A from 0 s, slide B from 20 s, and a closing sample so B can settle.
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(10, 0.3),
    sample(15, 0.3),
    sample(20, 0.7),
    sample(25, 0.7),
    sample(30, 0.7),
  ];
  assertEquals(keptAt(samples), [0, 20]);
});

Deno.test("camera-only jitter never settles, so nothing is kept after the first frame", () => {
  // Every sample moves about 40% of the cells against the one before it.
  const jitter = [0.4, 0.8, 0.4, 0.8, 0.4, 0.8, 0.4].map((share, i) =>
    sample(i * 5, share)
  );
  assertEquals(keptAt(jitter).length, 0);
});

Deno.test("scrolling is rejected because its next sample is still moving", () => {
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(10, 0.55),
    sample(15, 0.8),
    sample(20, 0.35),
    sample(25, 0.6),
    sample(30, 0.9),
  ];
  // Only the opening slide is kept; every scroll position is followed by a different one.
  assertEquals(keptAt(samples), [0]);
});

Deno.test("a duplicate of the last kept frame is rejected", () => {
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(30, 0.3),
    sample(35, 0.3),
    sample(60, 0.31),
    sample(65, 0.31),
  ];
  assertEquals(keptAt(samples), [0]);
});

Deno.test("small differences under the noise level are not a change", () => {
  const dim = grid(0, 100);
  const slightlyBrighter = grid(0, 110);
  assertEquals(changedShare(dim, slightlyBrighter), 0);
  assertEquals(changedShare(dim, grid(0, 160)), 1);
});

Deno.test("grids of different sizes differ entirely", () => {
  const small = { width: 2, height: 2, luma: new Uint8Array(4) };
  assertEquals(changedShare(small, grid(0)), 1);
});

Deno.test("a change is kept only minGapSeconds after the last kept frame", () => {
  // B settles at 5-10 s, only 10 s after A at 0 s: held back, then taken when the gap has passed at 15 s.
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(10, 0.7),
    sample(15, 0.7),
    sample(20, 0.7),
  ];
  assertEquals(keptAt(samples), [0, 15]);
});

Deno.test("a change that moves on before it is old enough is lost, not kept late", () => {
  // 0.7 appears at 10 s and settles at 15 s, but only 10 s after the frame at 0 s; the slide then changes again at 20 s.
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(10, 0.7),
    sample(15, 0.7),
    sample(20, 0.3),
    sample(25, 0.3),
  ];
  assertEquals(keptAt(samples), [0]);
});

Deno.test("no more than maxFrames are kept", () => {
  const alternating = Array.from(
    { length: 24 },
    (_, i) => sample(i * 20, i % 2 === 0 ? 0.3 : 0.8),
  );
  const doubled = alternating.flatMap((
    item,
  ) => [item, { ...item, atMs: item.atMs + 5000 }]);
  assertEquals(keptAt(doubled, { ...POLICY, maxFrames: 3 }).length, 3);
});

Deno.test("keepAll keeps every sample up to maxFrames, with its difference from the one before", () => {
  const samples = [
    sample(0, 0.3),
    sample(5, 0.3),
    sample(10, 0.8),
    sample(15, 0.8),
  ];
  const replayed = replayKeepRule(samples, {
    ...POLICY,
    keepAll: true,
    maxFrames: 3,
  });
  assertEquals(replayed.kept.map((item) => item.index), [0, 1, 2]);
  assertEquals(
    replayed.kept.map((item) => Math.round(item.diffScore * 10) / 10),
    [1, 0, 0.5],
  );
});

Deno.test("the state carries across bursts: a change settles on the next burst's first sample", () => {
  const first = advance(emptyKeepState<string>(), {
    atMs: at(0),
    thumb: slide(0.3),
    ref: "a",
  }, POLICY);
  assertEquals(first.kept.length, 0);
  assertEquals(first.state.candidate?.sample.ref, "a");
  // A new burst starts from the stored state and sees the same slide again.
  const second = advance(first.state, {
    atMs: at(65),
    thumb: slide(0.3),
    ref: "b",
  }, POLICY);
  assertEquals(second.kept.map((item) => item.sample.ref), ["a"]);
  assertEquals(second.state.lastKept?.atMs, at(0));
  assertEquals(second.state.keptCount, 1);
});

Deno.test("a candidate that is not settled is rejected so its file can be removed", () => {
  const first = advance(emptyKeepState<string>(), {
    atMs: at(0),
    thumb: slide(0.3),
    ref: "a",
  }, POLICY);
  const second = advance(first.state, {
    atMs: at(5),
    thumb: slide(0.9),
    ref: "b",
  }, POLICY);
  assertEquals(second.rejected, ["a"]);
  assertEquals(second.state.candidate?.sample.ref, "b");
});

Deno.test("the first sample counts as a change from nothing", () => {
  const { state } = advance(emptyKeepState<number>(), {
    atMs: at(0),
    thumb: slide(0.3),
    ref: 1,
  }, POLICY);
  assertEquals(state.candidate?.diffScore, 1);
});
