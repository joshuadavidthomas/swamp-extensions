// SPDX-License-Identifier: MIT
/**
 * Show a macOS notification with osascript. The title, message, subtitle, and
 * sound reach the AppleScript as `argv` arguments, never as part of its
 * source, so hostile or merely punctuated text cannot change what runs.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  type MethodResult,
  notifyOptions,
  now,
} from "./_lib/behavior.ts";
import { sendNotification } from "./_lib/notify.ts";
import { NotificationRecord } from "./_lib/schemas.ts";

/** Show macOS notifications from one definition. */
export const behavior = {
  type: "@josh/macos-notify/notifier",
  version: "2026.12.18.1",
  globalArguments: z.object({
    binary: z.string().min(1).default(
      "/usr/bin/osascript",
    ).describe(
      "Path to the osascript command; the default is macOS's bundled runner.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(15_000)
      .describe("Limit for the osascript command."),
  }),
  resources: {
    notification: {
      description:
        "The last macOS notification this definition showed, and when it was sent",
      schema: NotificationRecord,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    send: {
      description:
        "Show a macOS notification with the title and message given, as osascript arguments",
      kind: "action",
      arguments: z.object({
        title: z.string().trim().min(1).describe(
          "The notification title.",
        ),
        message: z.string().trim().min(1).describe(
          "The notification message text.",
        ),
        subtitle: z.string().trim().min(1).optional().describe(
          "Optional subtitle shown under the title.",
        ),
        sound: z.string().trim().min(1).optional().describe(
          "Optional macOS notification sound name, such as Glass or Ping.",
        ),
        key: z.string().trim().regex(/^[A-Za-z0-9._-]+$/).optional().describe(
          "Optional key suffix for the stored resource name (`notification-<key>`); omit to write `notification`.",
        ),
      }),
      execute: async (
        args: {
          title: string;
          message: string;
          subtitle?: string;
          sound?: string;
          key?: string;
        },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        ctx.logger.info("macOS notification: sending");
        await sendNotification(notifyOptions(ctx), args);
        const sentAt = now();
        const resourceName = args.key
          ? `notification-${args.key}`
          : "notification";
        const handle = await ctx.writeResource(
          "notification",
          resourceName,
          {
            title: args.title,
            message: args.message,
            subtitle: args.subtitle ?? null,
            sound: args.sound ?? null,
            sentAt,
            updatedAt: sentAt,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
rejectUnknownArguments(behavior);
