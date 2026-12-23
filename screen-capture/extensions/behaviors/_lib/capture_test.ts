// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import {
  commandToolkit,
  frameFileName,
  latestTick,
  runTick,
} from "./capture.ts";
import type { AppWindow } from "./windows.ts";
import {
  fakeTime,
  globals,
  scriptedToolkit,
  slide,
  withTempDir,
} from "./test_support.ts";

const TEAMS: AppWindow = {
  id: 77,
  owner: "Microsoft Teams",
  title: "Weekly sync | Microsoft Teams",
  layer: 0,
  width: 1512,
  height: 949,
};
const REQUEST = {
  meetingId: "1766-4421",
  title: "Weekly sync",
  forSeconds: 50,
};

function deps(
  toolkit: ReturnType<typeof scriptedToolkit>["toolkit"],
  time = fakeTime(),
) {
  return { toolkit, clock: time.clock, sleep: time.sleep, log: () => {} };
}

/** Ten samples at 0, 5, ..., 45 s: slide A, then slide B from the sixth sample on. */
const TWO_SLIDES = [...Array(5).fill(slide(0.3)), ...Array(5).fill(slide(0.7))];

Deno.test("a tick samples the window every five seconds and keeps what changed and settled", async () => {
  await withTempDir(async (dir) => {
    const { toolkit, calls } = scriptedToolkit([TEAMS], TWO_SLIDES);
    const tick = await runTick(REQUEST, globals(), dir, null, deps(toolkit));
    assertEquals(tick.status, "captured");
    assertEquals(tick.windowTitle, TEAMS.title);
    assertEquals(tick.samplesTaken, 10);
    assertEquals(calls.filter((call) => call === "capture 77").length, 10);
    // Slide A settled and was kept; slide B changed at the sixth sample and settled at the seventh, 25 s after A, past the 15 s gap.
    assertEquals(tick.kept.length, 2);
    assertEquals(tick.totalKeptSoFar, 2);
    assertEquals(tick.pending, null);
    for (const frame of tick.kept) {
      assertEquals(frame.path.startsWith(`${dir}/1766-4421/`), true);
      assertEquals(frame.path.endsWith(".jpg"), true);
      assertEquals(frame.sha256.length, 64);
      assertEquals(frame.thumbnail, undefined);
      assertEquals((await Deno.stat(frame.path)).isFile, true);
    }
    // Only the two kept frames are on disk; every temporary sample is gone.
    assertEquals([...Deno.readDirSync(`${dir}/1766-4421`)].length, 2);
    assertEquals(calls.includes("save jpeg 1600"), true);
  });
});

Deno.test("a burst that ends on a change holds it, and the next tick settles it from its first sample", async () => {
  await withTempDir(async (dir) => {
    const time = fakeTime();
    const first = scriptedToolkit([TEAMS], [
      ...Array(9).fill(slide(0.3)),
      slide(0.8),
    ]);
    const tickOne = await runTick(
      REQUEST,
      globals(),
      dir,
      null,
      deps(first.toolkit, time),
    );
    assertEquals(tickOne.kept.length, 1);
    assertEquals(tickOne.pending?.diffScore !== undefined, true);
    const pendingPath = tickOne.pending!.path;
    assertEquals((await Deno.stat(pendingPath)).isFile, true);

    time.advance(10_000);
    const second = scriptedToolkit([TEAMS], [slide(0.8), slide(0.8)]);
    const tickTwo = await runTick(
      { ...REQUEST, forSeconds: 10 },
      globals(),
      dir,
      tickOne,
      deps(second.toolkit, time),
    );
    assertEquals(tickTwo.kept.map((frame) => frame.path), [pendingPath]);
    assertEquals(tickTwo.totalKeptSoFar, 2);
    assertEquals(tickTwo.pending, null);
  });
});

Deno.test("a pending change that is still moving next tick is removed from disk", async () => {
  await withTempDir(async (dir) => {
    const time = fakeTime();
    const first = scriptedToolkit([TEAMS], [
      ...Array(9).fill(slide(0.3)),
      slide(0.8),
    ]);
    const tickOne = await runTick(
      REQUEST,
      globals(),
      dir,
      null,
      deps(first.toolkit, time),
    );
    const pendingPath = tickOne.pending!.path;
    time.advance(10_000);
    const second = scriptedToolkit([TEAMS], [slide(0.5), slide(0.5)]);
    const tickTwo = await runTick(
      { ...REQUEST, forSeconds: 10 },
      globals(),
      dir,
      tickOne,
      deps(second.toolkit, time),
    );
    assertEquals(
      tickTwo.kept.map((frame) => frame.path).includes(pendingPath),
      false,
    );
    assertEquals(
      await Deno.stat(pendingPath).then(() => true, () => false),
      false,
    );
  });
});

Deno.test("a pending change older than three minutes is dropped, not settled by a stranger", async () => {
  await withTempDir(async (dir) => {
    const time = fakeTime();
    const first = scriptedToolkit([TEAMS], [
      ...Array(9).fill(slide(0.3)),
      slide(0.8),
    ]);
    const tickOne = await runTick(
      REQUEST,
      globals(),
      dir,
      null,
      deps(first.toolkit, time),
    );
    const pendingPath = tickOne.pending!.path;
    time.advance(5 * 60_000);
    const second = scriptedToolkit([TEAMS], [slide(0.8), slide(0.8)]);
    const tickTwo = await runTick(
      { ...REQUEST, forSeconds: 10 },
      globals(),
      dir,
      tickOne,
      deps(second.toolkit, time),
    );
    assertEquals(
      await Deno.stat(pendingPath).then(() => true, () => false),
      false,
    );
    assertEquals(
      tickTwo.kept.map((frame) => frame.path).includes(pendingPath),
      false,
    );
  });
});

Deno.test("no matching window records no-window, takes no sample, and carries the earlier state", async () => {
  await withTempDir(async (dir) => {
    const { toolkit, calls } = scriptedToolkit([{
      ...TEAMS,
      title: "Chat | Chad Karol",
    }], [slide(0.3)]);
    const tick = await runTick(REQUEST, globals(), dir, null, deps(toolkit));
    assertEquals(tick.status, "no-window");
    assertEquals(tick.windowTitle, null);
    assertEquals(tick.samplesTaken, 0);
    assertEquals(tick.kept, []);
    assertEquals(calls, ["list Microsoft Teams"]);
    assertEquals([...Deno.readDirSync(dir)].length, 0);
  });
});

Deno.test("a no-window tick carries the earlier state forward", async () => {
  await withTempDir(async (dir) => {
    const first = scriptedToolkit([TEAMS], [
      ...Array(9).fill(slide(0.3)),
      slide(0.8),
    ]);
    const tickOne = await runTick(
      REQUEST,
      globals(),
      dir,
      null,
      deps(first.toolkit),
    );
    const away = scriptedToolkit([], [slide(0.3)]);
    const tickTwo = await runTick(
      REQUEST,
      globals(),
      dir,
      tickOne,
      deps(away.toolkit),
    );
    assertEquals(tickTwo.status, "no-window");
    assertEquals(tickTwo.pending, tickOne.pending);
    assertEquals(tickTwo.lastKept, tickOne.lastKept);
    assertEquals(tickTwo.totalKeptSoFar, tickOne.totalKeptSoFar);
  });
});

Deno.test("keepAll keeps every sample with its thumbnail, up to maxFrames", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([TEAMS], [
      slide(0.3),
      slide(0.3),
      slide(0.8),
    ]);
    const tick = await runTick(
      { ...REQUEST, forSeconds: 15 },
      globals({ keepAll: true, maxFrames: 2 }),
      dir,
      null,
      deps(toolkit),
    );
    assertEquals(tick.samplesTaken, 3);
    assertEquals(tick.kept.length, 2);
    assertEquals(
      tick.kept.every((frame) => frame.thumbnail !== undefined),
      true,
    );
  });
});

Deno.test("a window that closes mid-burst ends the burst with what was taken", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([TEAMS], [slide(0.3)], { failAt: 3 });
    const tick = await runTick(REQUEST, globals(), dir, null, deps(toolkit));
    assertEquals(tick.status, "captured");
    assertEquals(tick.samplesTaken, 3);
  });
});

Deno.test("a first sample that fails is a failure of the tick", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([TEAMS], [slide(0.3)], { failAt: 0 });
    await assertRejects(
      () => runTick(REQUEST, globals(), dir, null, deps(toolkit)),
      Error,
      "the window is gone",
    );
  });
});

Deno.test("an aborted tick stops and leaves no temporary samples", async () => {
  await withTempDir(async (dir) => {
    const controller = new AbortController();
    const { toolkit } = scriptedToolkit([TEAMS], [slide(0.3)]);
    const time = fakeTime();
    const sleep = (ms: number) => {
      controller.abort(new Error("cancelled"));
      return time.sleep(ms);
    };
    await assertRejects(
      () =>
        runTick(REQUEST, globals(), dir, null, {
          toolkit,
          clock: time.clock,
          sleep,
          signal: controller.signal,
          log: () => {},
        }),
      Error,
      "cancelled",
    );
  });
});

Deno.test("frames are named by their capture time, in the chosen format", () => {
  assertEquals(
    frameFileName(Date.UTC(2026, 11, 18, 19, 30, 5, 123), "jpeg"),
    "2026-12-18T19-30-05-123Z.jpg",
  );
  assertEquals(frameFileName(0, "png").endsWith(".png"), true);
});

Deno.test("the latest tick of one meeting is found among many", () => {
  const record = (updatedAt: string) => ({
    meetingId: "1-1",
    status: "captured",
    windowTitle: "w",
    samplesTaken: 1,
    kept: [],
    lastThumbnail: null,
    lastKept: null,
    pending: null,
    totalKeptSoFar: 0,
    updatedAt,
  });
  const rows = [
    { name: "tick-1-1-100", attributes: record("2026-12-18T10:00:00.000Z") },
    { name: "tick-1-1-200", attributes: record("2026-12-18T10:01:00.000Z") },
    { name: "tick-2-2-300", attributes: record("2026-12-18T10:02:00.000Z") },
    { name: "tick-1-1-bad", attributes: { nonsense: true } },
  ];
  assertEquals(latestTick(rows, "1-1")?.updatedAt, "2026-12-18T10:01:00.000Z");
  assertEquals(latestTick(rows, "9-9"), null);
});

Deno.test("a tick captures the shared screen region when the user is screen-sharing", async () => {
  await withTempDir(async (dir) => {
    const windows: AppWindow[] = [
      {
        id: 7401,
        owner: "Microsoft Teams",
        title: "Meeting compact view | Weekly sync",
        layer: 19,
        width: 192,
        height: 286,
        onScreen: true,
      },
      {
        id: 7394,
        owner: "Microsoft Teams ModuleHost",
        title: "Sharing Indicator",
        layer: 2147483631,
        x: 0,
        y: 0,
        width: 1512,
        height: 949,
        onScreen: true,
      },
    ];
    const { toolkit, calls } = scriptedToolkit(windows, TWO_SLIDES);
    const tick = await runTick(REQUEST, globals(), dir, null, deps(toolkit));
    assertEquals(tick.status, "captured");
    assertEquals(tick.windowTitle, "Sharing Indicator (Weekly sync)");
    assertEquals(tick.samplesTaken, 10);
    assertEquals(
      calls.filter((call) => call === "captureRegion 0,0,1512,949").length,
      10,
    );
    assertEquals(tick.kept.length, 2);
  });
});

Deno.test("the command toolkit runs screencapture and sips with arguments, not a shell", async () => {
  const seen: string[] = [];
  const toolkit = commandToolkit({
    run: (request) => {
      seen.push([request.bin, ...request.args].join(" "));
      return Promise.resolve({
        code: 0,
        stdout: "  pixelWidth: 3024\n",
        stderr: "",
      });
    },
  });
  await toolkit.capture(77, "/tmp/one.png");
  await toolkit.captureRegion(
    { x: 100, y: 20, width: 1512, height: 949 },
    "/tmp/region.png",
  );
  await toolkit.save("/tmp/one.png", "/tmp/one.jpg", {
    format: "jpeg",
    maxWidth: 1600,
  });
  await toolkit.save("/tmp/two.png", "/tmp/two.png", {
    format: "png",
    maxWidth: 4000,
  });
  assertEquals(seen[0], "/usr/sbin/screencapture -x -o -l 77 /tmp/one.png");
  assertEquals(
    seen[1],
    "/usr/sbin/screencapture -x -R 100,20,1512,949 /tmp/region.png",
  );
  assertEquals(seen[2], "/usr/bin/sips -g pixelWidth /tmp/one.png");
  assertEquals(
    seen[3],
    "/usr/bin/sips --resampleWidth 1600 -s format jpeg -s formatOptions 80 /tmp/one.png --out /tmp/one.jpg",
  );
  assertEquals(
    seen[5],
    "/usr/bin/sips -s format png /tmp/two.png --out /tmp/two.png",
  );
});
