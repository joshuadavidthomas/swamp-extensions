// SPDX-License-Identifier: MIT
/**
 * Finding the meeting window. macOS lists the on-screen windows owned by an
 * app (`CGWindowListCopyWindowInfo`, through a short JavaScript-for-Automation
 * script run by `osascript`), and `pickWindow` chooses the one whose title
 * matches the meeting. The chat and main windows, notification banners, and
 * small overlays are never chosen.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { type CommandSettings, runChecked } from "./cli.ts";
import { ScreenError } from "./errors.ts";

/** One on-screen window. */
export interface AppWindow {
  id: number;
  owner: string;
  title: string;
  layer: number;
  width: number;
  height: number;
}

/** Windows smaller than this in either direction are overlays, not a meeting. */
export const MIN_WINDOW_WIDTH = 400;
/** Windows shorter than this are overlays, not a meeting. */
export const MIN_WINDOW_HEIGHT = 240;

/** Titles of windows that are never the meeting: the app's own main, chat, calendar and notification windows. */
const GENERIC_TITLES = [
  /^(microsoft teams( notification)?|teams|main window|notification|notifications)$/i,
  /^(chat|calendar|activity|calls|files|apps|notification|notifications) \|/i,
];

/** The script `osascript -l JavaScript` runs; the owner name arrives as its one argument. */
export const LIST_WINDOWS_SCRIPT = [
  'ObjC.import("CoreGraphics");',
  "function run(argv) {",
  "  const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);",
  "  const list = ObjC.deepUnwrap(ObjC.castRefToObject(ref));",
  "  return JSON.stringify(list.filter((w) => w.kCGWindowOwnerName === argv[0]).map((w) => ({",
  '    id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName, title: w.kCGWindowName || "", layer: w.kCGWindowLayer,',
  "    width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height })));",
  "}",
].join("\n");

const WindowRows = z.array(z.object({
  id: z.number().int(),
  owner: z.string(),
  title: z.string(),
  layer: z.number().int(),
  width: z.number(),
  height: z.number(),
}));

/** Read the script's JSON reply into windows. */
export function parseWindows(json: string): AppWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new ScreenError("The window list was not JSON.", { cause });
  }
  const rows = WindowRows.safeParse(parsed);
  if (!rows.success) {
    throw new ScreenError(
      `The window list had an unexpected form: ${rows.error.message}`,
    );
  }
  return rows.data;
}

/** The on-screen windows owned by `app`. */
export async function listWindows(
  settings: CommandSettings,
  osascript: string,
  app: string,
): Promise<AppWindow[]> {
  const result = await runChecked(settings, osascript, [
    "-l",
    "JavaScript",
    "-e",
    LIST_WINDOWS_SCRIPT,
    app,
  ]);
  return parseWindows(result.stdout.trim());
}

/** Lowercase letters and digits only, so "Q4 sync — Plan" and "q4 sync plan" compare equal. */
export function normalizeTitle(title: string): string {
  return title.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Whether a window could be a meeting window at all, whatever its title. */
export function isCandidateWindow(window: AppWindow): boolean {
  return window.layer === 0 &&
    window.title.trim() !== "" &&
    window.width >= MIN_WINDOW_WIDTH &&
    window.height >= MIN_WINDOW_HEIGHT &&
    !GENERIC_TITLES.some((pattern) => pattern.test(window.title.trim()));
}

/** Whether a window's title names the meeting: one contains the other, ignoring case, punctuation and a trailing " | Microsoft Teams". */
export function titleMatches(
  windowTitle: string,
  meetingTitle: string,
): boolean {
  const meeting = normalizeTitle(meetingTitle);
  if (meeting === "") return false;
  const trimmed = windowTitle.replace(/\s*\|\s*microsoft teams\s*$/i, "");
  const window = normalizeTitle(trimmed);
  if (window === "") return false;
  return window.includes(meeting) ||
    (window.length >= 6 && meeting.includes(window));
}

/** The window of the meeting, or null when none of the app's windows names it. The largest wins a tie. */
export function pickWindow(
  windows: AppWindow[],
  meetingTitle: string,
): AppWindow | null {
  const matches = windows
    .filter((window) =>
      isCandidateWindow(window) && titleMatches(window.title, meetingTitle)
    )
    .sort((a, b) => b.width * b.height - a.width * a.height);
  return matches[0] ?? null;
}
