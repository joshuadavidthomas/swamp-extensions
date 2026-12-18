// SPDX-License-Identifier: MIT
/**
 * Builds the osascript invocation for one notification and runs it. The
 * caller's text is passed only as `argv` to a fixed AppleScript handler, never
 * interpolated into the script source, so quotes, backslashes, newlines, and
 * non-ASCII text in a title or message cannot change what runs.
 *
 * @module
 */
import { assertSuccess, type NotifyOptions, runOsascript } from "./cli.ts";

/** What `send` shows: a title and message, plus an optional subtitle and sound name. */
export interface NotificationInput {
  title: string;
  message: string;
  subtitle?: string;
  sound?: string;
}

/**
 * The full osascript argument list for one notification. Handler lines are
 * fixed except for whether a subtitle and sound were given; title, message,
 * subtitle, and sound follow as four separate arguments (empty when omitted,
 * so their positions never move).
 */
export function osascriptArgs(input: NotificationInput): string[] {
  let display =
    "display notification (item 2 of argv) with title (item 1 of argv)";
  if (input.subtitle) display += " subtitle (item 3 of argv)";
  if (input.sound) display += " sound name (item 4 of argv)";
  return [
    "-e",
    "on run argv",
    "-e",
    display,
    "-e",
    "end run",
    input.title,
    input.message,
    input.subtitle ?? "",
    input.sound ?? "",
  ];
}

/** Show one notification; throws NotifyCommandError when osascript refuses it. */
export async function sendNotification(
  options: NotifyOptions,
  input: NotificationInput,
): Promise<void> {
  const result = await runOsascript(options, osascriptArgs(input));
  assertSuccess("osascript", result);
}
