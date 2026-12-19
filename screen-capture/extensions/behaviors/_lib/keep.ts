// SPDX-License-Identifier: MIT
/**
 * The keep rule: which samples of a shared window become frames. A sample is
 * kept when it has changed (more than `changedShare` of the cells differ from
 * the last kept frame) and settled (the next sample differs from it by at most
 * `settledShare`), at least `minGapSeconds` after the last kept frame, and
 * while fewer than `maxFrames` are kept. A slide holds still. Camera tiles and
 * scrolling keep moving, so they never settle.
 *
 * Everything here is pure. `advance` takes one sample at a time and returns the
 * new state, so a burst can stop and the next one carry on; `replayKeepRule`
 * runs it over a list of samples, which is how thresholds are tuned.
 *
 * @module
 */
import { changedShare, type Thumb } from "./thumbs.ts";

/** The thresholds the rule reads. */
export interface KeepPolicy {
  changedShare: number;
  settledShare: number;
  minGapSeconds: number;
  maxFrames: number;
  /** Keep every sample up to maxFrames, for raw material. */
  keepAll: boolean;
}

/** One sample: when it was taken, its grid, and whatever the caller attaches (a file path, an index). */
export interface KeepSample<Ref> {
  atMs: number;
  thumb: Thumb;
  ref: Ref;
}

/** A sample that changed and waits for the next one to show it settled. */
export interface Candidate<Ref> {
  sample: KeepSample<Ref>;
  diffScore: number;
}

/** What the rule carries from one sample to the next, and from one burst to the next. */
export interface KeepState<Ref> {
  lastKept: { atMs: number; thumb: Thumb } | null;
  candidate: Candidate<Ref> | null;
  keptCount: number;
}

/** A sample the rule kept, with how far it differed from the frame before it. */
export interface Kept<Ref> {
  sample: KeepSample<Ref>;
  diffScore: number;
}

/** The outcome of one sample. */
export interface Advanced<Ref> {
  state: KeepState<Ref>;
  kept: Kept<Ref>[];
  /** Candidates this sample rejected; their saved files can go. */
  rejected: Ref[];
}

/** The state before any sample. */
export function emptyKeepState<Ref>(keptCount = 0): KeepState<Ref> {
  return { lastKept: null, candidate: null, keptCount };
}

function acceptCandidate<Ref>(
  candidate: Candidate<Ref>,
  state: KeepState<Ref>,
  policy: KeepPolicy,
): boolean {
  if (state.keptCount >= policy.maxFrames) return false;
  const gapMs = policy.minGapSeconds * 1000;
  return state.lastKept === null ||
    candidate.sample.atMs - state.lastKept.atMs >= gapMs;
}

/** Feed one sample to the rule. */
export function advance<Ref>(
  before: KeepState<Ref>,
  sample: KeepSample<Ref>,
  policy: KeepPolicy,
): Advanced<Ref> {
  let state = before;
  const kept: Kept<Ref>[] = [];
  const rejected: Ref[] = [];

  if (policy.keepAll) {
    if (state.keptCount >= policy.maxFrames) return { state, kept, rejected };
    const diffScore = state.lastKept
      ? changedShare(sample.thumb, state.lastKept.thumb)
      : 1;
    kept.push({ sample, diffScore });
    state = {
      lastKept: { atMs: sample.atMs, thumb: sample.thumb },
      candidate: null,
      keptCount: state.keptCount + 1,
    };
    return { state, kept, rejected };
  }

  const waiting = state.candidate;
  if (waiting) {
    const settled =
      changedShare(sample.thumb, waiting.sample.thumb) <= policy.settledShare;
    state = { ...state, candidate: null };
    if (settled && acceptCandidate(waiting, state, policy)) {
      kept.push({ sample: waiting.sample, diffScore: waiting.diffScore });
      state = {
        lastKept: { atMs: waiting.sample.atMs, thumb: waiting.sample.thumb },
        candidate: null,
        keptCount: state.keptCount + 1,
      };
    } else {
      rejected.push(waiting.sample.ref);
    }
  }

  if (state.keptCount < policy.maxFrames) {
    const diffScore = state.lastKept
      ? changedShare(sample.thumb, state.lastKept.thumb)
      : 1;
    if (diffScore > policy.changedShare) {
      state = { ...state, candidate: { sample, diffScore } };
    }
  }
  return { state, kept, rejected };
}

/** What a replay kept, and how many samples it saw. */
export interface Replayed {
  kept: { index: number; atMs: number; diffScore: number }[];
  samples: number;
}

/** Run the rule over a list of samples taken in order, as one long burst. The last sample never settles, since nothing follows it. */
export function replayKeepRule(
  samples: { atMs: number; thumb: Thumb }[],
  policy: KeepPolicy,
): Replayed {
  let state = emptyKeepState<number>();
  const kept: Replayed["kept"] = [];
  samples.forEach((sample, index) => {
    const step = advance(state, {
      atMs: sample.atMs,
      thumb: sample.thumb,
      ref: index,
    }, policy);
    state = step.state;
    for (const item of step.kept) {
      kept.push({
        index: item.sample.ref,
        atMs: item.sample.atMs,
        diffScore: item.diffScore,
      });
    }
  });
  return { kept, samples: samples.length };
}
