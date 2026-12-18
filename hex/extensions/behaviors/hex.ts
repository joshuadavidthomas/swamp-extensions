// SPDX-License-Identifier: MIT
/**
 * Read-only access to the Hex app's CLI: list meetings and the meeting in
 * progress, read one meeting's transcript, chapters, recording folder, and
 * manifest audio and invitee data, search, read settings and status, and take
 * a screenshot.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  hexOptions,
  type MethodResult,
  now,
} from "./_lib/behavior.ts";
import { assertSuccess, parseJson, runHex } from "./_lib/cli.ts";
import { HexTransportError } from "./_lib/errors.ts";
import { buildShowRecord, readManifest } from "./_lib/manifest.ts";
import {
  LiveRecord,
  MeetingsRecord,
  MeetingsResponse,
  ScreenshotRecord,
  SearchRecord,
  SettingsRecord,
  SettingsResponse,
  ShowRecord,
  ShowResponse,
  StatusRecord,
  StatusResponse,
} from "./_lib/schemas.ts";

/** Read-only access to the Hex app's meetings, settings, status, and screenshots. */
export const behavior = {
  type: "@josh/hex/hex",
  version: "2026.12.18.1",
  globalArguments: z.object({
    binary: z.string().min(1).default(
      "/Applications/Hex.app/Contents/MacOS/hex",
    ).describe(
      "Path to the hex command; the default is the Hex app's CLI.",
    ),
    meetingsDir: z.string().min(1).optional().describe(
      "Hex meetings folder; defaults to ~/Library/Application Support/hex/meetings.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(300_000)
      .describe("Limit for each command; Hex export can take minutes."),
  }),
  resources: {
    meetings: {
      description: "Recorded meetings from hex meetings list",
      schema: MeetingsRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    live: {
      description:
        "The meeting in progress, or null fields when none is recording",
      schema: LiveRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    show: {
      description:
        "One meeting's metadata, entries, chapters, recording folder, and manifest audio and invitee data",
      schema: ShowRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    search: {
      description: "The text output of hex meetings search",
      schema: SearchRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    settings: {
      description: "Hex settings read with list or get",
      schema: SettingsRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    status: {
      description: "What the running Hex is doing",
      schema: StatusRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
    screenshot: {
      description: "The path of a screenshot Hex saved",
      schema: ScreenshotRecord,
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "Record the meetings Hex lists, newest first, and the live meeting when one is recording",
      kind: "list",
      arguments: z.object({
        limit: z.number().int().min(1).max(200).default(200).describe(
          "Most meetings to list (Hex allows 1-200); truncated is true when more exist.",
        ),
        since: z.string().trim().min(1).optional().describe(
          "Only meetings overlapping this time or later: a date, a timestamp, or epoch milliseconds, as hex meetings list --since accepts.",
        ),
        until: z.string().trim().min(1).optional().describe(
          "Only meetings up to this time, as hex meetings list --until accepts.",
        ),
      }),
      execute: async (
        args: { limit: number; since?: string; until?: string },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: listing meetings");
        const label = "hex meetings list";
        const command = [
          "meetings",
          "list",
          "--json",
          "--limit",
          String(args.limit),
        ];
        if (args.since) command.push("--since", args.since);
        if (args.until) command.push("--until", args.until);
        const result = await runHex(hexOptions(ctx), command);
        assertSuccess(label, result);
        const response = parseJson(label, result, MeetingsResponse);
        const live = response.meetings.find((meeting) => meeting.in_progress);
        const updatedAt = now();
        const meetingsHandle = await ctx.writeResource(
          "meetings",
          "meetings",
          { ...response, updatedAt },
        );
        const liveHandle = await ctx.writeResource("live", "live", {
          id: live?.id ?? null,
          title: live?.title ?? null,
          startedAtMs: live?.timestamp_ms ?? null,
          updatedAt,
        });
        return { dataHandles: [meetingsHandle, liveHandle] };
      },
    },
    show: {
      description:
        "Record one meeting's transcript, chapters, recording folder, and manifest audio and invitee data",
      kind: "read",
      arguments: z.object({
        meetingId: z.string().trim().min(1).describe(
          "Meeting id, unique prefix, or latest.",
        ),
      }),
      execute: async (
        args: { meetingId: string },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: showing meeting");
        const label = "hex meetings show";
        const result = await runHex(hexOptions(ctx), [
          "meetings",
          "show",
          "--json",
          "--",
          args.meetingId,
        ]);
        assertSuccess(label, result);
        const response = parseJson(label, result, ShowResponse);
        const { dir, manifest } = await readManifest(
          ctx.globalArgs,
          response.meeting.id,
        );
        const record = buildShowRecord(response, dir, manifest, now());
        const handle = await ctx.writeResource(
          "show",
          `show-${response.meeting.id}`,
          { ...record },
        );
        return { dataHandles: [handle] };
      },
    },
    search: {
      description: "Search recorded meeting transcripts and notes",
      kind: "list",
      arguments: z.object({
        query: z.string().trim().min(1).describe("Search query."),
        limit: z.number().int().min(1).default(10).describe(
          "Maximum matching passages.",
        ),
      }),
      execute: async (
        args: { query: string; limit: number },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: searching meetings");
        const label = "hex meetings search";
        const result = await runHex(hexOptions(ctx), [
          "meetings",
          "search",
          "--limit",
          String(args.limit),
          "--",
          args.query,
        ]);
        assertSuccess(label, result);
        const handle = await ctx.writeResource("search", "search", {
          query: args.query,
          limit: args.limit,
          output: result.stdout,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
    settings: {
      description: "Read every Hex setting, or the settings under a prefix",
      kind: "read",
      arguments: z.object({
        prefix: z.string().trim().min(1).optional().describe(
          "Setting key or prefix, such as meetings; omit to list all.",
        ),
      }),
      execute: async (
        args: { prefix?: string },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: reading settings");
        const label = args.prefix ? "hex settings get" : "hex settings list";
        const command = args.prefix
          ? ["settings", "get", "--json", "--", args.prefix]
          : ["settings", "list", "--json"];
        const result = await runHex(hexOptions(ctx), command);
        assertSuccess(label, result);
        const response = parseJson(label, result, SettingsResponse);
        const handle = await ctx.writeResource("settings", "settings", {
          ...response,
          prefix: args.prefix ?? null,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
    status: {
      description: "Record what the running Hex is doing",
      kind: "read",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: reading status");
        const label = "hex status";
        const result = await runHex(hexOptions(ctx), ["status", "--json"]);
        assertSuccess(label, result);
        const response = parseJson(label, result, StatusResponse);
        const handle = await ctx.writeResource("status", "status", {
          ...response,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
    screenshot: {
      description:
        "Take a screenshot of the display under the pointer and record its path",
      kind: "action",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("Hex: taking a screenshot");
        const label = "hex screenshot";
        const result = await runHex(hexOptions(ctx), ["screenshot"]);
        assertSuccess(label, result);
        const path = result.stdout.trim();
        if (!path) {
          throw new HexTransportError(`${label} did not print a path.`);
        }
        const handle = await ctx.writeResource("screenshot", "screenshot", {
          path,
          updatedAt: now(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
rejectUnknownArguments(behavior);
