// SPDX-License-Identifier: MIT
/**
 * One capture tick: find the meeting window, sample it every few seconds for a
 * burst, and keep the samples the keep rule says changed and settled. The
 * macOS commands sit behind `Toolkit`, so the tick's logic runs in tests
 * without a screen.
 *
 * A sample that changed is saved at once and held as a candidate; the next
 * sample, in this burst or the next tick's, decides whether it stays. A burst
 * that ends mid-decision writes the candidate into its record.
 *
 * @module
 */
import { createHash } from "node:crypto";
import {
  type CommandSettings,
  OSASCRIPT,
  runChecked,
  SCREENCAPTURE,
  SIPS,
} from "./cli.ts";
import { ScreenError } from "./errors.ts";
import {
  advance,
  emptyKeepState,
  type KeepPolicy,
  type KeepSample,
  type KeepState,
} from "./keep.ts";
import {
  type KeptFrame,
  type PendingFrame,
  type ScreenGlobalArgs,
  TickRecord,
} from "./schemas.ts";
import {
  decodeThumb,
  encodeThumb,
  parseBmp,
  type Thumb,
  THUMB_HEIGHT,
  THUMB_WIDTH,
} from "./thumbs.ts";
import { type AppWindow, listWindows, pickTarget } from "./windows.ts";

/** The macOS side of a tick. */
export interface Toolkit {
  /** The app's windows (across Spaces, plus helper windows such as Teams' sharing indicator). */
  listWindows(app: string): Promise<AppWindow[]>;
  /** Save one window to a PNG. */
  capture(windowId: number, to: string): Promise<void>;
  /** Save one screen region (in display points) to a PNG. */
  captureRegion(
    region: { x: number; y: number; width: number; height: number },
    to: string,
  ): Promise<void>;
  /** Shrink an image to the comparison grid. */
  thumbnail(path: string): Promise<Thumb>;
  /** Write the kept form of a sample: at most `maxWidth` wide, in the chosen format. */
  save(
    from: string,
    to: string,
    options: { format: "jpeg" | "png"; maxWidth: number },
  ): Promise<void>;
}

/** The toolkit that runs `osascript`, `screencapture` and `sips`. */
export function commandToolkit(settings: CommandSettings): Toolkit {
  return {
    listWindows: (app) => listWindows(settings, OSASCRIPT, app),
    async capture(windowId, to) {
      // -x: no sound; -o: no window shadow; -l: this window only, even when covered.
      await runChecked(settings, SCREENCAPTURE, [
        "-x",
        "-o",
        "-l",
        String(windowId),
        to,
      ]);
    },
    async captureRegion({ x, y, width, height }, to) {
      // -x: no sound; -R: screen rectangle in display points (e.g. Teams' Sharing Indicator).
      await runChecked(settings, SCREENCAPTURE, [
        "-x",
        "-R",
        `${Math.round(x)},${Math.round(y)},${Math.round(width)},${
          Math.round(height)
        }`,
        to,
      ]);
    },
    async thumbnail(path) {
      const bmp = `${path}.thumb.bmp`;
      try {
        await runChecked(settings, SIPS, [
          "-z",
          String(THUMB_HEIGHT),
          String(THUMB_WIDTH),
          "-s",
          "format",
          "bmp",
          path,
          "--out",
          bmp,
        ]);
        return parseBmp(await Deno.readFile(bmp));
      } finally {
        await Deno.remove(bmp).catch(() => {});
      }
    },
    async save(from, to, { format, maxWidth }) {
      const probe = await runChecked(settings, SIPS, [
        "-g",
        "pixelWidth",
        from,
      ]);
      const width = Number(/pixelWidth:\s*(\d+)/.exec(probe.stdout)?.[1]);
      const args = Number.isFinite(width) && width > maxWidth
        ? ["--resampleWidth", String(maxWidth)]
        : [];
      const encoding = format === "jpeg"
        ? ["-s", "format", "jpeg", "-s", "formatOptions", "80"]
        : ["-s", "format", "png"];
      await runChecked(settings, SIPS, [
        ...args,
        ...encoding,
        from,
        "--out",
        to,
      ]);
    },
  };
}

/** A sample's two files: the PNG `screencapture` wrote, and where the frame goes if it is kept. */
interface SampleFiles {
  temporary: string;
  final: string;
}

/** A candidate carried over from the last tick is older than this and is dropped, not settled by a stranger. */
export const STALE_PENDING_MS = 3 * 60_000;

/** The keep rule's thresholds out of a definition's settings. */
export function policyOf(args: ScreenGlobalArgs): KeepPolicy {
  return {
    changedShare: args.changedShare,
    settledShare: args.settledShare,
    minGapSeconds: args.minGapSeconds,
    maxFrames: args.maxFrames,
    keepAll: args.keepAll,
  };
}

/** The file name a frame is saved under: its capture time. */
export function frameFileName(atMs: number, format: "jpeg" | "png"): string {
  return `${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.${
    format === "jpeg" ? "jpg" : "png"
  }`;
}

/** The newest `tick-<meetingId>-*` record, or null. */
export function latestTick(
  rows: { name: string; attributes: unknown }[],
  meetingId: string,
): TickRecord | null {
  const prefix = `tick-${meetingId}-`;
  let best: TickRecord | null = null;
  for (const row of rows) {
    if (!row.name.startsWith(prefix)) continue;
    const parsed = TickRecord.safeParse(row.attributes);
    if (
      parsed.success &&
      (best === null || parsed.data.updatedAt > best.updatedAt)
    ) best = parsed.data;
  }
  return best;
}

/** Everything a tick needs besides the toolkit. */
export interface TickDeps {
  toolkit: Toolkit;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  log: (message: string, properties?: Record<string, string | number>) => void;
}

/** What a tick is asked to do. */
export interface TickRequest {
  meetingId: string;
  title: string;
  forSeconds: number;
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await Deno.readFile(path)).digest("hex");
}

async function removeQuietly(path: string): Promise<void> {
  await Deno.remove(path).catch(() => {});
}

/** Rebuild the keep rule's state from the last tick, dropping a candidate that went stale. */
async function carriedState(
  previous: TickRecord | null,
  nowMs: number,
): Promise<KeepState<SampleFiles>> {
  if (previous === null) return emptyKeepState(0);
  const lastKept = previous.lastKept
    ? {
      atMs: Date.parse(previous.lastKept.capturedAt),
      thumb: decodeThumb(previous.lastKept.thumbnail),
    }
    : null;
  const pending = previous.pending;
  if (pending === null) {
    return { lastKept, candidate: null, keptCount: previous.totalKeptSoFar };
  }
  const atMs = Date.parse(pending.capturedAt);
  if (nowMs - atMs > STALE_PENDING_MS) {
    await removeQuietly(pending.path);
    return { lastKept, candidate: null, keptCount: previous.totalKeptSoFar };
  }
  const sample: KeepSample<SampleFiles> = {
    atMs,
    thumb: decodeThumb(pending.thumbnail),
    ref: { temporary: "", final: pending.path },
  };
  return {
    lastKept,
    candidate: { sample, diffScore: pending.diffScore },
    keptCount: previous.totalKeptSoFar,
  };
}

function pendingOf(state: KeepState<SampleFiles>): PendingFrame | null {
  const candidate = state.candidate;
  if (candidate === null) return null;
  return {
    capturedAt: new Date(candidate.sample.atMs).toISOString(),
    path: candidate.sample.ref.final,
    diffScore: candidate.diffScore,
    thumbnail: encodeThumb(candidate.sample.thumb),
  };
}

/** Run one tick and return its record. The caller writes it. */
export async function runTick(
  request: TickRequest,
  args: ScreenGlobalArgs,
  frameDir: string,
  previous: TickRecord | null,
  deps: TickDeps,
): Promise<TickRecord> {
  const { toolkit, clock, sleep, signal } = deps;
  const policy = policyOf(args);
  const windows = await toolkit.listWindows(args.app);
  const target = pickTarget(windows, request.title);
  const nowMs = clock();
  const base = {
    meetingId: request.meetingId,
    lastThumbnail: previous?.lastThumbnail ?? null,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (target === null) {
    deps.log("no {app} window matches {title}", {
      app: args.app,
      title: request.title,
    });
    return {
      ...base,
      status: "no-window",
      windowTitle: null,
      samplesTaken: 0,
      kept: [],
      lastKept: previous?.lastKept ?? null,
      pending: previous?.pending ?? null,
      totalKeptSoFar: previous?.totalKeptSoFar ?? 0,
    };
  }

  let state = await carriedState(previous, nowMs);
  const meetingDir = `${frameDir}/${request.meetingId}`;
  await Deno.mkdir(meetingDir, { recursive: true });
  const scratch = await Deno.makeTempDir({ prefix: "screen-capture-" });
  const kept: KeptFrame[] = [];
  let lastThumbnail = previous?.lastThumbnail ?? null;
  let samplesTaken = 0;
  const everyMs = args.everySeconds * 1000;
  const burstMs = request.forSeconds * 1000;
  const startedAt = clock();
  try {
    for (let n = 0; n * everyMs < burstMs; n++) {
      const wait = startedAt + n * everyMs - clock();
      if (wait > 0) await sleep(wait);
      signal?.throwIfAborted();
      const files: SampleFiles = {
        temporary: `${scratch}/sample-${n}.png`,
        final: "",
      };
      const atMs = clock();
      let thumb: Thumb;
      try {
        if (target.kind === "window") {
          await toolkit.capture(target.id, files.temporary);
        } else {
          await toolkit.captureRegion(target, files.temporary);
        }
        thumb = await toolkit.thumbnail(files.temporary);
      } catch (error) {
        // The window closing mid-burst ends the burst; a first sample that fails is a real failure.
        if (samplesTaken === 0) throw error;
        deps.log("stopped the burst after {samples} samples: {reason}", {
          samples: samplesTaken,
          reason: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      samplesTaken += 1;
      files.final = `${meetingDir}/${frameFileName(atMs, args.format)}`;
      const step = advance(state, { atMs, thumb, ref: files }, policy);
      state = step.state;
      lastThumbnail = encodeThumb(thumb);
      const held = state.candidate?.sample.ref === files ||
        step.kept.some((item) => item.sample.ref === files);
      if (held) {
        await toolkit.save(files.temporary, files.final, {
          format: args.format,
          maxWidth: args.maxWidth,
        });
      }
      for (const gone of step.rejected) await removeQuietly(gone.final);
      for (const item of step.kept) {
        kept.push({
          capturedAt: new Date(item.sample.atMs).toISOString(),
          path: item.sample.ref.final,
          sha256: await sha256(item.sample.ref.final),
          diffScore: item.diffScore,
          thumbnail: args.keepAll ? encodeThumb(item.sample.thumb) : undefined,
        });
      }
    }
  } finally {
    await Deno.remove(scratch, { recursive: true }).catch(() => {});
  }
  if (samplesTaken === 0) throw new ScreenError("The tick took no samples.");
  return {
    ...base,
    status: "captured",
    windowTitle: target.title,
    samplesTaken,
    kept,
    lastThumbnail,
    lastKept: state.lastKept
      ? {
        capturedAt: new Date(state.lastKept.atMs).toISOString(),
        thumbnail: encodeThumb(state.lastKept.thumb),
      }
      : null,
    pending: pendingOf(state),
    totalKeptSoFar: state.keptCount,
    updatedAt: new Date(clock()).toISOString(),
  };
}
