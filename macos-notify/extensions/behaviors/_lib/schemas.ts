// SPDX-License-Identifier: MIT
/** Shared Zod shapes for the notification record. @module */
import { z } from "npm:zod@4.6.7";

/** Any JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** Parsed JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;

/** Settings of one notifier instance. */
export interface NotifyGlobalArgs {
  binary: string;
  timeoutMs: number;
}

/** Stored `notification` record: what was shown, and when. */
export const NotificationRecord = z.object({
  title: z.string().min(1),
  message: z.string().min(1),
  subtitle: z.string().nullable(),
  sound: z.string().nullable(),
  sentAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
/** Parsed notification record. */
export type NotificationRecord = z.output<typeof NotificationRecord>;
