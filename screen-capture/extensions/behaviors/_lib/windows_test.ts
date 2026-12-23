// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { ScreenError } from "./errors.ts";
import {
  type AppWindow,
  isCandidateWindow,
  LIST_WINDOWS_SCRIPT,
  listWindows,
  normalizeTitle,
  parseWindows,
  pickShareTarget,
  pickTarget,
  pickWindow,
  titleMatches,
} from "./windows.ts";

const window = (overrides: Partial<AppWindow> = {}): AppWindow => ({
  id: 1,
  owner: "Microsoft Teams",
  title: "Weekly sync | Microsoft Teams",
  layer: 0,
  width: 1512,
  height: 949,
  ...overrides,
});

Deno.test("the window whose title names the meeting is picked", () => {
  const windows = [
    window({ id: 10, title: "Chat | Chad Karol" }),
    window({ id: 11, title: "Weekly sync | Microsoft Teams" }),
    window({ id: 12, title: "Microsoft Teams" }),
  ];
  assertEquals(pickWindow(windows, "Weekly sync")?.id, 11);
});

Deno.test("titles compare without case, punctuation or the app suffix", () => {
  assertEquals(
    titleMatches("Q4 sync — Plan | Microsoft Teams", "q4 sync: plan"),
    true,
  );
  assertEquals(titleMatches("Standup", "Weekly sync"), false);
  assertEquals(titleMatches("Weekly sync", ""), false);
  assertEquals(normalizeTitle("  Café—Plan! "), "cafe plan");
});

Deno.test("a short window title contained in a long meeting title still matches", () => {
  assertEquals(
    titleMatches("Budget review", "Budget review with finance and ops"),
    true,
  );
  assertEquals(titleMatches("1:1", "Weekly 1:1 with Chad"), false);
});

Deno.test("empty titles, generic windows, overlays and other layers are skipped", () => {
  assertEquals(isCandidateWindow(window({ title: "" })), false);
  assertEquals(isCandidateWindow(window({ title: "   " })), false);
  assertEquals(isCandidateWindow(window({ title: "Microsoft Teams" })), false);
  assertEquals(
    isCandidateWindow(window({ title: "Chat | Weekly sync" })),
    false,
  );
  assertEquals(
    isCandidateWindow(window({ title: "Calendar | Microsoft Teams" })),
    false,
  );
  assertEquals(isCandidateWindow(window({ title: "Notification" })), false);
  assertEquals(isCandidateWindow(window({ width: 300 })), false);
  assertEquals(isCandidateWindow(window({ height: 100 })), false);
  assertEquals(isCandidateWindow(window({ layer: 25 })), false);
  assertEquals(
    isCandidateWindow(window({ title: "Sharing Indicator" })),
    false,
  );
  assertEquals(
    isCandidateWindow(
      window({ title: "Meeting compact view | Weekly sync" }),
    ),
    false,
  );
  assertEquals(
    isCandidateWindow(
      window({ title: "Sharing control bar | Pinned window" }),
    ),
    false,
  );
  assertEquals(isCandidateWindow(window()), true);
});

Deno.test("a meeting window on another Space is still found, while on-screen windows win ties", () => {
  const offSpace = window({
    id: 1,
    width: 2000,
    height: 1200,
    onScreen: false,
  });
  const onSpace = window({ id: 2, width: 1400, height: 900, onScreen: true });
  assertEquals(pickWindow([offSpace], "Weekly sync")?.id, 1);
  assertEquals(pickWindow([offSpace, onSpace], "Weekly sync")?.id, 2);
});

Deno.test("active local screen share picks Teams Sharing Indicator region when it matches the meeting", () => {
  const indicator: AppWindow = {
    id: 7394,
    owner: "Microsoft Teams ModuleHost",
    title: "Sharing Indicator",
    layer: 2147483631,
    x: 1512,
    y: 0,
    width: 1920,
    height: 1080,
    onScreen: true,
  };
  const compact: AppWindow = {
    id: 7401,
    owner: "Microsoft Teams",
    title: "Meeting compact view | Meeting with Josh Thomas",
    layer: 19,
    width: 192,
    height: 286,
    onScreen: true,
  };
  const target = pickTarget([compact, indicator], "Meeting with Josh Thomas");
  assertEquals(target, {
    kind: "region",
    x: 1512,
    y: 0,
    width: 1920,
    height: 1080,
    title: "Sharing Indicator (Meeting with Josh Thomas)",
  });
  // Off-screen meeting window also proves the share belongs to this meeting.
  const offSpace = window({
    id: 7373,
    title: "Meeting with Josh Thomas",
    onScreen: false,
  });
  assertEquals(
    pickShareTarget([offSpace, indicator], "Meeting with Josh Thomas")?.kind,
    "region",
  );
  // Single-window share (layer 0 Sharing Indicator) targets the specific shared window id beneath it.
  const windowShareIndicator: AppWindow = {
    id: 7716,
    owner: "Microsoft Teams ModuleHost",
    title: "Sharing Indicator",
    layer: 0,
    x: 0,
    y: 33,
    width: 1512,
    height: 949,
    onScreen: true,
    sharedWindow: {
      id: 7365,
      owner: "Microsoft Teams",
      title: "Calendar",
    },
  };
  assertEquals(
    pickTarget([compact, windowShareIndicator], "Meeting with Josh Thomas"),
    {
      kind: "window",
      id: 7365,
      title: "Shared window: Calendar (Meeting with Josh Thomas)",
    },
  );
  // Layer-0 Sharing Indicator without a resolved shared window does not blindly capture the screen region.
  assertEquals(
    pickShareTarget(
      [compact, { ...windowShareIndicator, sharedWindow: undefined }],
      "Meeting with Josh Thomas",
    ),
    null,
  );
  // A share for a different meeting is not captured.
  assertEquals(pickTarget([compact, indicator], "Other sync"), null);
  // An off-screen Sharing Indicator is ignored.
  assertEquals(
    pickTarget(
      [compact, { ...indicator, onScreen: false }],
      "Meeting with Josh Thomas",
    ),
    null,
  );
});

Deno.test("window listing queries all Spaces and includes helper processes", () => {
  assertEquals(LIST_WINDOWS_SCRIPT.includes("kCGWindowListOptionAll"), true);
  assertEquals(LIST_WINDOWS_SCRIPT.includes("startsWith(prefix)"), true);
  assertEquals(LIST_WINDOWS_SCRIPT.includes("kCGWindowIsOnscreen"), true);
});

Deno.test("a meeting named like a chat is still found by its own title", () => {
  assertEquals(
    pickWindow(
      [window({ title: "Chat about budget | Microsoft Teams" })],
      "Chat about budget",
    )?.id,
    1,
  );
});

Deno.test("no matching window gives null", () => {
  assertEquals(
    pickWindow(
      [window({ title: "Chat | Weekly sync" }), window({ title: "" })],
      "Weekly sync",
    ),
    null,
  );
  assertEquals(pickWindow([], "Weekly sync"), null);
});

Deno.test("of two matching windows the larger one wins", () => {
  const windows = [
    window({ id: 1, width: 800, height: 600 }),
    window({ id: 2, width: 1600, height: 900 }),
  ];
  assertEquals(pickWindow(windows, "Weekly sync")?.id, 2);
});

Deno.test("parseWindows reads the script's JSON and refuses anything else", () => {
  assertEquals(parseWindows(JSON.stringify([window()])), [window()]);
  assertEquals(parseWindows("[]"), []);
  try {
    parseWindows("not json");
    throw new Error("should have thrown");
  } catch (error) {
    assertEquals(error instanceof ScreenError, true);
  }
  try {
    parseWindows('[{"id":"x"}]');
    throw new Error("should have thrown");
  } catch (error) {
    assertEquals(error instanceof ScreenError, true);
  }
});

Deno.test("listWindows passes the app as the script's argument, never inside its text", async () => {
  const requests: string[][] = [];
  const found = await listWindows(
    {
      run: (request) => {
        requests.push(request.args);
        return Promise.resolve({
          code: 0,
          stdout: `${JSON.stringify([window()])}\n`,
          stderr: "",
        });
      },
    },
    "/usr/bin/osascript",
    'Teams"; do shell script "x',
  );
  assertEquals(found.length, 1);
  assertEquals(requests[0].slice(0, 3), ["-l", "JavaScript", "-e"]);
  assertEquals(requests[0][3].includes("do shell script"), false);
  assertEquals(requests[0][4], 'Teams"; do shell script "x');
});

Deno.test("a failing osascript is reported with its code", async () => {
  await assertRejects(
    () =>
      listWindows(
        { run: () => Promise.resolve({ code: 1, stdout: "", stderr: "boom" }) },
        "/usr/bin/osascript",
        "Teams",
      ),
    Error,
    "osascript failed (exit 1)",
  );
});
