// SPDX-License-Identifier: MIT
/**
 * Finding the meeting window (or active screen-share region). macOS lists the
 * windows owned by an app and its helper processes (`CGWindowListCopyWindowInfo`,
 * through a short JavaScript-for-Automation script run by `osascript`), across
 * all Spaces. `pickTarget` chooses either the shared display/window region when
 * the user is actively screen-sharing in this meeting (Teams' `Sharing
 * Indicator`), or the meeting window whose title matches the meeting. The chat
 * and main windows, notification banners, and small overlays are never chosen.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { type CommandSettings, runChecked } from "./cli.ts";
import { ScreenError } from "./errors.ts";

/** One window reported by macOS. */
export interface AppWindow {
  id: number;
  owner: string;
  title: string;
  layer: number;
  x?: number;
  y?: number;
  width: number;
  height: number;
  onScreen?: boolean;
  /** For a layer-0 Sharing Indicator (single-window share), the window directly beneath it in z-order. */
  sharedWindow?: {
    id: number;
    owner: string;
    title: string;
  };
}

/** What a capture burst will sample: a single window or a shared screen region. */
export type CaptureTarget =
  | { kind: "window"; id: number; title: string }
  | {
    kind: "region";
    x: number;
    y: number;
    width: number;
    height: number;
    title: string;
  };

/** Windows smaller than this in either direction are overlays, not a meeting. */
export const MIN_WINDOW_WIDTH = 400;
/** Windows shorter than this are overlays, not a meeting. */
export const MIN_WINDOW_HEIGHT = 240;

/** Titles of windows that are never the meeting: the app's own main, chat, calendar, sharing and notification windows. */
const GENERIC_TITLES = [
  /^(microsoft teams( notification)?|teams|main window|notification|notifications|sharing indicator|sharing control bar)$/i,
  /^(chat|calendar|activity|calls|files|apps|notification|notifications|meeting compact view|sharing control bar) \|/i,
];

const SHARING_INDICATOR_TITLE = /^sharing indicator$/i;
const COMPACT_MEETING_TITLE = /^meeting compact view\s*\|\s*(.+)$/i;

/** The script `osascript -l JavaScript` runs; the owner name arrives as its one argument. */
export const LIST_WINDOWS_SCRIPT = [
  'ObjC.import("CoreGraphics");',
  "function run(argv) {",
  "  const allRef = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);",
  "  const all = ObjC.deepUnwrap(ObjC.castRefToObject(allRef));",
  "  const onRef = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);",
  "  const onScreen = ObjC.deepUnwrap(ObjC.castRefToObject(onRef));",
  '  const prefix = argv[0] + " ";',
  "  const near = (a, b) => Math.abs(a - b) <= 16;",
  "  function findSharedWindow(ind) {",
  "    if (ind.kCGWindowLayer !== 0) return undefined;",
  "    const idx = onScreen.findIndex((w) => w.kCGWindowNumber === ind.kCGWindowNumber);",
  "    if (idx < 0) return undefined;",
  "    const b = ind.kCGWindowBounds;",
  "    for (let i = idx + 1; i < onScreen.length; i++) {",
  "      const w = onScreen[i];",
  '      if (w.kCGWindowLayer !== 0 || (w.kCGWindowName || "") === "Sharing Indicator") continue;',
  "      const wb = w.kCGWindowBounds;",
  "      if (wb.Width < 400 || wb.Height < 240) continue;",
  "      if (near(wb.X, b.X) && near(wb.Y, b.Y) && near(wb.Width, b.Width) && near(wb.Height, b.Height)) {",
  '        return { id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName || "", title: w.kCGWindowName || "" };',
  "      }",
  "    }",
  "    return undefined;",
  "  }",
  '  return JSON.stringify(all.filter((w) => w.kCGWindowOwnerName === argv[0] || (w.kCGWindowOwnerName || "").startsWith(prefix)).map((w) => {',
  "    const row = {",
  '      id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName, title: w.kCGWindowName || "", layer: w.kCGWindowLayer,',
  "      x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y,",
  "      width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height,",
  "      onScreen: Boolean(w.kCGWindowIsOnscreen),",
  "    };",
  '    if ((w.kCGWindowName || "").trim().toLowerCase() === "sharing indicator") {',
  "      const shared = findSharedWindow(w);",
  "      if (shared) row.sharedWindow = shared;",
  "    }",
  "    return row;",
  "  }));",
  "}",
].join("\n");

const WindowRows = z.array(z.object({
  id: z.number().int(),
  owner: z.string(),
  title: z.string(),
  layer: z.number().int(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number(),
  height: z.number(),
  onScreen: z.boolean().optional(),
  sharedWindow: z.object({
    id: z.number().int(),
    owner: z.string(),
    title: z.string(),
  }).optional(),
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

/** Windows owned by `app` (and its helper processes) across all Spaces. */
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

/** The window of the meeting, or null when none of the app's windows names it. Prefers on-screen windows, then largest area. */
export function pickWindow(
  windows: AppWindow[],
  meetingTitle: string,
): AppWindow | null {
  const matches = windows
    .filter((window) =>
      isCandidateWindow(window) && titleMatches(window.title, meetingTitle)
    )
    .sort((a, b) => {
      const aOn = a.onScreen !== false ? 1 : 0;
      const bOn = b.onScreen !== false ? 1 : 0;
      if (aOn !== bOn) return bOn - aOn;
      return b.width * b.height - a.width * a.height;
    });
  return matches[0] ?? null;
}

/** Whether a window is Teams' floating compact PiP for this meeting. */
function isCompactMeetingWindow(
  window: AppWindow,
  meetingTitle: string,
): boolean {
  const match = COMPACT_MEETING_TITLE.exec(window.title.trim());
  return match !== null && titleMatches(match[1], meetingTitle);
}

/** Whether a window is Teams' on-screen red-border Sharing Indicator with concrete bounds (any layer — full-screen shares use a top overlay layer). */
function isSharingIndicator(
  window: AppWindow,
): window is AppWindow & { x: number; y: number } {
  return window.onScreen !== false &&
    SHARING_INDICATOR_TITLE.test(window.title.trim()) &&
    typeof window.x === "number" && Number.isFinite(window.x) &&
    typeof window.y === "number" && Number.isFinite(window.y) &&
    window.width >= MIN_WINDOW_WIDTH &&
    window.height >= MIN_WINDOW_HEIGHT;
}

/** The shared screen or shared window when the local user is actively sharing in this meeting, or null. */
export function pickShareTarget(
  windows: AppWindow[],
  meetingTitle: string,
): CaptureTarget | null {
  const indicators = windows
    .filter(isSharingIndicator)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  const indicator = indicators[0];
  if (!indicator) return null;
  const belongsToMeeting = pickWindow(windows, meetingTitle) !== null ||
    windows.some((window) => isCompactMeetingWindow(window, meetingTitle));
  if (!belongsToMeeting) return null;
  // Single-window share: Teams puts Sharing Indicator on layer 0 right above the shared window.
  // Capture that specific window id with -l so covering windows (like a terminal or editor) are never captured.
  if (indicator.layer === 0) {
    if (indicator.sharedWindow) {
      const label = indicator.sharedWindow.title.trim() ||
        indicator.sharedWindow.owner.trim() || "shared window";
      return {
        kind: "window",
        id: indicator.sharedWindow.id,
        title: `Shared window: ${label} (${meetingTitle.trim()})`,
      };
    }
    return null;
  }
  // Full-screen share: Teams puts Sharing Indicator on an overlay layer covering the whole display.
  return {
    kind: "region",
    x: Math.round(indicator.x),
    y: Math.round(indicator.y),
    width: Math.round(indicator.width),
    height: Math.round(indicator.height),
    title: `${indicator.title.trim()} (${meetingTitle.trim()})`,
  };
}

/** Pick what to capture for this meeting: active local screen/window share first, else the meeting window. */
export function pickTarget(
  windows: AppWindow[],
  meetingTitle: string,
): CaptureTarget | null {
  const shared = pickShareTarget(windows, meetingTitle);
  if (shared !== null) return shared;
  const window = pickWindow(windows, meetingTitle);
  if (window === null) return null;
  return { kind: "window", id: window.id, title: window.title };
}
