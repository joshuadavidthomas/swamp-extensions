// SPDX-License-Identifier: MIT
/**
 * Bursts of captures of one app's window, keeping a frame only when the window
 * changed and then settled. `capture` runs one burst for a meeting, `collect`
 * puts a meeting's kept frames on its clock, `prune` removes frames that are no
 * longer needed, and `replay` shows what other thresholds would have kept from
 * raw samples. The pre-flight check `screen-recording-allowed` refuses a
 * capture when macOS has not granted Screen Recording, instead of saving black
 * frames. No image is sent anywhere or read by a model.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import type { BehaviorContext, MethodResult } from "./_lib/behavior.ts";
import { now } from "./_lib/behavior.ts";
import {
  commandToolkit,
  latestTick,
  policyOf,
  runTick,
} from "./_lib/capture.ts";
import { OSASCRIPT } from "./_lib/cli.ts";
import { ScreenError } from "./_lib/errors.ts";
import { foldersToPrune, placeFrames, replayTicks } from "./_lib/frames.ts";
import { expandHome } from "./_lib/paths.ts";
import {
  evaluateScreenRecording,
  osascriptProbe,
  type PermissionProbe,
} from "./_lib/permission.ts";
import {
  FramesRecord,
  PrunedRecord,
  ReplayRecord,
  type ScreenGlobalArgs,
  TickRecord,
} from "./_lib/schemas.ts";

/** What a pre-flight check is given. */
export interface CheckContext {
  globalArgs: ScreenGlobalArgs;
  /** Test seam that replaces the Screen Recording probe. */
  permissionProbe?: PermissionProbe;
}

const MEETING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Frames of one app's window, kept when they changed and settled. */
export const behavior = {
  type: "@josh/screen-capture/screen",
  version: "2026.12.18.1",
  globalArguments: z.object({
    dir: z.string().min(1).default("~/.local/share/meeting-notes/frames")
      .describe(
        "Where frames are saved, as <dir>/<meetingId>/<time>.jpg. Keep it outside every repository.",
      ),
    app: z.string().min(1).default("Microsoft Teams").describe(
      "The app whose window is captured: the owner name macOS gives its windows.",
    ),
    everySeconds: z.number().int().min(1).max(60).default(5).describe(
      "Seconds between samples within a burst.",
    ),
    changedShare: z.number().min(0).max(1).default(0.2).describe(
      "A sample is a change when more than this share of the thumbnail cells differ from the last kept frame.",
    ),
    settledShare: z.number().min(0).max(1).default(0.05).describe(
      "A change is kept when the next sample differs from it by at most this share of the cells.",
    ),
    minGapSeconds: z.number().min(0).default(15).describe(
      "Least time between two kept frames.",
    ),
    maxFrames: z.number().int().min(1).default(120).describe(
      "Most frames kept for one meeting.",
    ),
    format: z.enum(["jpeg", "png"]).default("jpeg").describe(
      "The file format of a kept frame.",
    ),
    maxWidth: z.number().int().min(100).default(1600).describe(
      "A kept frame wider than this many pixels is shrunk to it.",
    ),
    keepAll: z.boolean().default(false).describe(
      "Keep every sample (up to maxFrames) with its thumbnail, as raw material for replay. For a screen-raw definition.",
    ),
  }),
  resources: {
    tick: {
      description:
        "One capture burst: the window found, the frames kept, and the state the next burst carries on from",
      schema: TickRecord,
      lifetime: "30d" as const,
      garbageCollection: 5,
    },
    frames: {
      description:
        "A meeting's kept frames, each placed at its offset from the meeting's start",
      schema: FramesRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    pruned: {
      description: "The capture folders and files the last prune removed",
      schema: PrunedRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    replay: {
      description:
        "What this definition's thresholds would keep from one meeting's raw samples",
      schema: ReplayRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  checks: {
    "screen-recording-allowed": {
      description:
        "Refuse to capture unless macOS has granted Screen Recording to the capturing program; read with CGPreflightScreenCaptureAccess, which never shows the system prompt",
      labels: ["policy", "live"],
      appliesTo: ["capture"],
      execute: async (
        { permissionProbe }: CheckContext,
      ): Promise<{ pass: boolean; errors?: string[] }> =>
        await evaluateScreenRecording(
          permissionProbe ?? osascriptProbe({}, OSASCRIPT),
        ),
    },
  },
  methods: {
    capture: {
      description:
        "Take one burst of samples of the meeting's window, keep the ones that changed and settled, and record the tick as tick-<meetingId>-<time>. Records no-window and ends when no window of the app matches the meeting's title",
      kind: "action",
      arguments: z.object({
        meetingId: z.string().regex(MEETING_ID).max(128).describe(
          "The Hex meeting id; names the frames folder and the tick records.",
        ),
        title: z.string().trim().min(1).describe(
          "The meeting's title, matched against the app's window titles.",
        ),
        forSeconds: z.number().int().min(1).max(300).default(50).describe(
          "How long the burst lasts.",
        ),
      }),
      execute: async (
        args: { meetingId: string; title: string; forSeconds: number },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        const settings = { signal: ctx.signal, run: ctx.commandRunner };
        const previous = latestTick(
          await ctx.readModelData(ctx.definition.name, "tick"),
          args.meetingId,
        );
        const clock = ctx.clock ?? Date.now;
        const tick = await runTick(
          args,
          ctx.globalArgs,
          expandHome(ctx.globalArgs.dir),
          previous,
          {
            toolkit: ctx.toolkit ?? commandToolkit(settings),
            clock,
            sleep: ctx.sleep ??
              ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
            signal: ctx.signal,
            log: (message, properties) => ctx.logger.info(message, properties),
          },
        );
        ctx.logger.info(
          "screen {meetingId}: {status}, {samples} samples, {kept} kept",
          {
            meetingId: args.meetingId,
            status: tick.status,
            samples: tick.samplesTaken,
            kept: tick.kept.length,
          },
        );
        const handle = await ctx.writeResource(
          "tick",
          `tick-${args.meetingId}-${clock()}`,
          tick,
        );
        return { dataHandles: [handle] };
      },
    },
    collect: {
      description:
        "Join a meeting's tick records into frames-<meetingId>: each kept frame with its offset from the meeting's start. Frames from before the start or after the end, and frames whose file is gone, are left out. Writes an empty list when no tick exists",
      kind: "read",
      arguments: z.object({
        meetingId: z.string().regex(MEETING_ID).max(128).describe(
          "The Hex meeting id.",
        ),
        startedAtMs: z.number().int().nonnegative().describe(
          "When the meeting started, in epoch milliseconds.",
        ),
        durationMs: z.number().int().nonnegative().nullable().optional()
          .describe(
            "The meeting's length in milliseconds; frames more than 5 seconds past it are dropped. Omit or give null when unknown.",
          ),
      }),
      execute: async (
        args: {
          meetingId: string;
          startedAtMs: number;
          durationMs?: number | null;
        },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        const prefix = `tick-${args.meetingId}-`;
        const ticks = (await ctx.readModelData(ctx.definition.name, "tick"))
          .filter((row) => row.name.startsWith(prefix))
          .flatMap((row) => {
            const parsed = TickRecord.safeParse(row.attributes);
            return parsed.success ? [parsed.data] : [];
          });
        const placed = placeFrames(ticks, {
          startedAtMs: args.startedAtMs,
          durationMs: args.durationMs ?? undefined,
        });
        const present = [];
        let droppedMissing = 0;
        for (const frame of placed.frames) {
          const exists = await Deno.stat(expandHome(frame.path)).then(
            (info) => info.isFile,
            () => false,
          );
          if (exists) present.push(frame);
          else droppedMissing += 1;
        }
        ctx.logger.info(
          "screen {meetingId}: {frames} frames from {ticks} ticks",
          {
            meetingId: args.meetingId,
            frames: present.length,
            ticks: ticks.length,
          },
        );
        const handle = await ctx.writeResource(
          "frames",
          `frames-${args.meetingId}`,
          {
            meetingId: args.meetingId,
            frames: present,
            count: present.length,
            droppedOutside: placed.droppedOutside,
            droppedMissing,
            updatedAt: now(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
    prune: {
      description:
        "Delete the capture folders of meetings that are done, and any folder whose newest frame is older than maxAgeDays. Only direct subfolders of dir are touched; the result is recorded as pruned",
      kind: "action",
      arguments: z.object({
        doneMeetingIds: z.array(z.string().regex(MEETING_ID).max(128)).default(
          [],
        ).describe("Meetings whose frames are no longer needed."),
        maxAgeDays: z.number().min(0).default(30).describe(
          "A folder whose newest file is older than this many days is removed.",
        ),
      }),
      execute: async (
        args: { doneMeetingIds: string[]; maxAgeDays: number },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        const dir = expandHome(ctx.globalArgs.dir);
        const home = Deno.env.get("HOME");
        if (!dir.startsWith("/") || dir === "/" || dir === home) {
          throw new ScreenError(
            `Refusing to prune ${dir}: dir must be an absolute folder of its own, not the root or the home folder.`,
          );
        }
        const folders = await listFolders(dir);
        const doomed = foldersToPrune(
          folders.map(({ name, newestMs }) => ({ name, newestMs })),
          {
            doneMeetingIds: args.doneMeetingIds,
            maxAgeDays: args.maxAgeDays,
            nowMs: (ctx.clock ?? Date.now)(),
          },
        );
        let removedFiles = 0;
        for (const name of doomed) {
          removedFiles += folders.find((folder) =>
            folder.name === name
          )?.files ?? 0;
          await Deno.remove(`${dir}/${name}`, { recursive: true });
        }
        ctx.logger.info("screen prune: {dirs} folders, {files} files", {
          dirs: doomed.length,
          files: removedFiles,
        });
        const handle = await ctx.writeResource("pruned", "pruned", {
          removedDirs: doomed,
          removedFiles,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
    replay: {
      description:
        "Run this definition's thresholds over a meeting's raw samples (the keepAll ticks of a screen-raw definition, which hold thumbnails) and record what it would have kept as replay-<meetingId>. No image is read",
      kind: "read",
      arguments: z.object({
        meetingId: z.string().regex(MEETING_ID).max(128).describe(
          "The meeting whose raw samples to replay.",
        ),
        startedAtMs: z.number().int().nonnegative().describe(
          "When the meeting started, in epoch milliseconds.",
        ),
        source: z.string().trim().min(1).describe(
          "The keepAll definition whose tick records hold the raw samples, such as screen-raw.",
        ),
      }),
      execute: async (
        args: { meetingId: string; startedAtMs: number; source: string },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        const prefix = `tick-${args.meetingId}-`;
        const ticks = (await ctx.readModelData(args.source, "tick"))
          .filter((row) => row.name.startsWith(prefix))
          .flatMap((row) => {
            const parsed = TickRecord.safeParse(row.attributes);
            return parsed.success ? [parsed.data] : [];
          });
        const record = replayTicks(
          ticks,
          args.startedAtMs,
          policyOf(ctx.globalArgs),
          args.meetingId,
          now(),
        );
        ctx.logger.info(
          "screen replay {meetingId}: {kept} of {samples} samples kept",
          {
            meetingId: args.meetingId,
            kept: record.kept.length,
            samples: record.samples,
          },
        );
        const handle = await ctx.writeResource(
          "replay",
          `replay-${args.meetingId}`,
          record,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
rejectUnknownArguments(behavior);

/** A folder of one meeting's frames, with its newest file's time and its file count. */
interface FolderInfo {
  name: string;
  newestMs: number;
  files: number;
}

/** The direct subfolders of `dir` with safe names, never following a link. A missing `dir` has none. */
async function listFolders(dir: string): Promise<FolderInfo[]> {
  const folders: FolderInfo[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (
        !entry.isDirectory || entry.isSymlink || !MEETING_ID.test(entry.name)
      ) continue;
      let newestMs =
        (await Deno.lstat(`${dir}/${entry.name}`)).mtime?.getTime() ?? 0;
      let files = 0;
      for await (const file of Deno.readDir(`${dir}/${entry.name}`)) {
        if (!file.isFile) continue;
        files += 1;
        newestMs = Math.max(
          newestMs,
          (await Deno.lstat(`${dir}/${entry.name}/${file.name}`)).mtime
            ?.getTime() ?? 0,
        );
      }
      folders.push({ name: entry.name, newestMs, files });
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  return folders;
}
