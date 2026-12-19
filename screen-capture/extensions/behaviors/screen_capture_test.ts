// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { encodeThumb } from "./_lib/thumbs.ts";
import {
  bmpBytes,
  fakeTime,
  scriptedToolkit,
  setup,
  slide,
  withTempDir,
} from "./_lib/test_support.ts";
import type { AppWindow } from "./_lib/windows.ts";
import { behavior } from "./screen_capture.ts";

const { methods, checks } = behavior;

const TEAMS: AppWindow = {
  id: 77,
  owner: "Microsoft Teams",
  title: "Weekly sync | Microsoft Teams",
  layer: 0,
  width: 1512,
  height: 949,
};
const START = 1_766_000_000_000;

const tick = (
  capturedAt: number[],
  extra: { path?: (at: number) => string } = {},
) => ({
  meetingId: "1766-4421",
  status: "captured" as const,
  windowTitle: "Weekly sync",
  samplesTaken: capturedAt.length,
  kept: capturedAt.map((at) => ({
    capturedAt: new Date(at).toISOString(),
    path: extra.path?.(at) ?? `/frames/${at}.jpg`,
    sha256: "a".repeat(64),
    diffScore: 0.5,
  })),
  lastThumbnail: null,
  lastKept: null,
  pending: null,
  totalKeptSoFar: capturedAt.length,
  updatedAt: new Date(Math.max(...capturedAt, 0)).toISOString(),
});

Deno.test("capture writes one tick record named for the meeting and the time", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([TEAMS], [
      ...Array(5).fill(slide(0.3)),
      ...Array(5).fill(slide(0.7)),
    ]);
    const time = fakeTime(START);
    const { ctx, written } = setup({ toolkit, time, globals: { dir } });
    const result = await methods.capture.execute({
      meetingId: "1766-4421",
      title: "Weekly sync",
      forSeconds: 50,
    }, ctx);
    assertEquals(result.dataHandles.length, 1);
    const [record] = written();
    assertEquals(record.specName, "tick");
    assertEquals(record.name.startsWith("tick-1766-4421-"), true);
    assertEquals(record.data.status, "captured");
    assertEquals(record.data.samplesTaken, 10);
    assertEquals((record.data.kept as unknown[]).length, 2);
    assertEquals(record.data.totalKeptSoFar, 2);
  });
});

Deno.test("capture carries the previous tick of the same meeting only", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([TEAMS], [slide(0.3), slide(0.3)]);
    const earlier = {
      ...tick([START - 60_000]),
      totalKeptSoFar: 119,
      lastKept: {
        capturedAt: new Date(START - 60_000).toISOString(),
        thumbnail: encodeThumb(slide(0.3)),
      },
    };
    const other = {
      ...tick([START - 30_000]),
      meetingId: "9-9",
      totalKeptSoFar: 50,
    };
    const rows = {
      "screen/tick": [
        { name: "tick-1766-4421-1", attributes: earlier },
        { name: "tick-9-9-2", attributes: other },
      ],
    };
    const { ctx, written } = setup({
      toolkit,
      time: fakeTime(START),
      rows,
      globals: { dir, maxFrames: 120 },
    });
    await methods.capture.execute({
      meetingId: "1766-4421",
      title: "Weekly sync",
      forSeconds: 10,
    }, ctx);
    assertEquals(written()[0].data.totalKeptSoFar, 119);
    assertEquals(written()[0].data.kept, []);
  });
});

Deno.test("capture with no matching window records no-window and ends cleanly", async () => {
  await withTempDir(async (dir) => {
    const { toolkit } = scriptedToolkit([{ ...TEAMS, title: "Chat | Chad" }], [
      slide(0.3),
    ]);
    const { ctx, written } = setup({ toolkit, globals: { dir } });
    await methods.capture.execute({
      meetingId: "1766-4421",
      title: "Weekly sync",
      forSeconds: 50,
    }, ctx);
    assertEquals(written()[0].data.status, "no-window");
    assertEquals(written()[0].data.samplesTaken, 0);
  });
});

Deno.test("collect puts kept frames on the meeting's clock, sorted, and leaves out those outside it", async () => {
  await withTempDir(async (dir) => {
    const at = (offsetMs: number) => START + offsetMs;
    const offsets = [60_000, 9_000_000, -3_000, 20_000, -9_000, 3_700_000];
    const files = offsets.map((offset) => `${dir}/${offset}.jpg`);
    for (const file of files) await Deno.writeTextFile(file, "x");
    const rows = {
      "screen/tick": [
        {
          name: "tick-1766-4421-1",
          attributes: tick(offsets.slice(0, 3).map(at), {
            path: (a) => `${dir}/${a - START}.jpg`,
          }),
        },
        {
          name: "tick-1766-4421-2",
          attributes: tick(offsets.slice(3).map(at), {
            path: (a) => `${dir}/${a - START}.jpg`,
          }),
        },
        {
          name: "tick-9-9-1",
          attributes: { ...tick([START + 5_000]), meetingId: "9-9" },
        },
      ],
    };
    const { ctx, written } = setup({ rows });
    await methods.collect.execute({
      meetingId: "1766-4421",
      startedAtMs: START,
      durationMs: 3_600_000,
    }, ctx);
    const [record] = written();
    assertEquals(record.specName, "frames");
    assertEquals(record.name, "frames-1766-4421");
    const frames = record.data.frames as {
      offsetMs: number;
      clock: string;
      path: string;
    }[];
    assertEquals(frames.map((frame) => frame.offsetMs), [
      -3_000,
      20_000,
      60_000,
    ]);
    assertEquals(frames.map((frame) => frame.clock), [
      "00:00",
      "00:20",
      "01:00",
    ]);
    assertEquals(record.data.count, 3);
    assertEquals(record.data.droppedOutside, 3);
    assertEquals(record.data.droppedMissing, 0);
  });
});

Deno.test("collect drops frames whose file is gone and writes an empty list when no tick exists", async () => {
  const rows = {
    "screen/tick": [{
      name: "tick-1766-4421-1",
      attributes: tick([START + 10_000]),
    }],
  };
  const gone = setup({ rows });
  await methods.collect.execute(
    { meetingId: "1766-4421", startedAtMs: START },
    gone.ctx,
  );
  assertEquals(gone.written()[0].data.count, 0);
  assertEquals(gone.written()[0].data.droppedMissing, 1);

  const unknown = setup({ rows });
  await methods.collect.execute({
    meetingId: "1766-4421",
    startedAtMs: START,
    durationMs: null,
  }, unknown.ctx);
  assertEquals(unknown.written()[0].data.droppedMissing, 1);

  const none = setup();
  await methods.collect.execute({
    meetingId: "1766-4421",
    startedAtMs: START,
    durationMs: 1000,
  }, none.ctx);
  assertEquals(none.written()[0].data.frames, []);
  assertEquals(none.written()[0].data.count, 0);
});

Deno.test("prune removes done meetings' folders and old ones, and nothing else", async () => {
  await withTempDir(async (dir) => {
    for (const name of ["1-1", "2-2", "3-3", "not a meeting"]) {
      await Deno.mkdir(`${dir}/${name}`);
      await Deno.writeTextFile(`${dir}/${name}/a.jpg`, "x");
      await Deno.writeTextFile(`${dir}/${name}/b.jpg`, "x");
    }
    await Deno.writeTextFile(`${dir}/loose.txt`, "x");
    const old = new Date(START - 40 * 86_400_000);
    await Deno.utime(`${dir}/2-2/a.jpg`, old, old);
    await Deno.utime(`${dir}/2-2/b.jpg`, old, old);
    await Deno.utime(`${dir}/2-2`, old, old);
    const { ctx, written } = setup({
      globals: { dir },
      time: fakeTime(Date.now()),
    });
    await methods.prune.execute(
      { doneMeetingIds: ["1-1"], maxAgeDays: 30 },
      ctx,
    );
    const [record] = written();
    assertEquals(record.specName, "pruned");
    assertEquals([...(record.data.removedDirs as string[])].sort(), [
      "1-1",
      "2-2",
    ]);
    assertEquals(record.data.removedFiles, 4);
    const left = [...Deno.readDirSync(dir)].map((entry) => entry.name).sort();
    assertEquals(left, ["3-3", "loose.txt", "not a meeting"]);
  });
});

Deno.test("prune of a missing folder removes nothing and refuses a dangerous one", async () => {
  const missing = setup({ globals: { dir: "/definitely/not/a/frames/dir" } });
  await methods.prune.execute(
    { doneMeetingIds: [], maxAgeDays: 30 },
    missing.ctx,
  );
  assertEquals(missing.written()[0].data.removedDirs, []);
  for (
    const dir of ["/", "relative/frames", Deno.env.get("HOME") ?? "/Users/none"]
  ) {
    const refused = setup({ globals: { dir } });
    await assertRejects(
      () =>
        methods.prune.execute(
          { doneMeetingIds: [], maxAgeDays: 30 },
          refused.ctx,
        ),
      Error,
      "Refusing to prune",
    );
  }
});

Deno.test("replay runs this definition's thresholds over another definition's raw samples", async () => {
  const raw = (offsetMs: number, share: number) => ({
    capturedAt: new Date(START + offsetMs).toISOString(),
    path: `/raw/${offsetMs}.jpg`,
    sha256: "b".repeat(64),
    diffScore: 1,
    thumbnail: encodeThumb(slide(share)),
  });
  const rawTick = {
    ...tick([START]),
    kept: [
      raw(0, 0.3),
      raw(5_000, 0.3),
      raw(10_000, 0.3),
      raw(15_000, 0.3),
      raw(20_000, 0.8),
      raw(25_000, 0.8),
      raw(30_000, 0.8),
    ],
  };
  const rows = {
    "screen-raw/tick": [{ name: "tick-1766-4421-1", attributes: rawTick }],
  };
  const { ctx, written } = setup({ rows });
  await methods.replay.execute({
    meetingId: "1766-4421",
    startedAtMs: START,
    source: "screen-raw",
  }, ctx);
  const [record] = written();
  assertEquals(record.specName, "replay");
  assertEquals(record.name, "replay-1766-4421");
  assertEquals(record.data.samples, 7);
  assertEquals(
    (record.data.kept as { offsetMs: number }[]).map((item) => item.offsetMs),
    [0, 20_000],
  );
  // A stricter definition keeps fewer.
  const strict = setup({ rows, globals: { minGapSeconds: 30 } });
  await methods.replay.execute({
    meetingId: "1766-4421",
    startedAtMs: START,
    source: "screen-raw",
  }, strict.ctx);
  assertEquals((strict.written()[0].data.kept as unknown[]).length, 1);
});

Deno.test("the screen-recording-allowed check passes when granted and refuses, with the fix, when denied", async () => {
  const check = checks["screen-recording-allowed"];
  assertEquals(
    await check.execute({
      globalArgs: setup().ctx.globalArgs,
      permissionProbe: () => Promise.resolve(true),
    }),
    { pass: true },
  );
  const denied = await check.execute({
    globalArgs: setup().ctx.globalArgs,
    permissionProbe: () => Promise.resolve(false),
  });
  assertEquals(denied.pass, false);
  assertEquals(denied.errors?.[0].includes("System Settings"), true);
  assertEquals(check.appliesTo, ["capture"]);
});

Deno.test("the real sips shrinks and converts a generated BMP", async () => {
  if (Deno.build.os !== "darwin") return;
  await withTempDir(async (dir) => {
    const { commandToolkit } = await import("./_lib/capture.ts");
    const source = `${dir}/in.bmp`;
    await Deno.writeFile(source, bmpBytes(slide(0.5), { bits: 32 }));
    const toolkit = commandToolkit({});
    const thumb = await toolkit.thumbnail(source);
    assertEquals([thumb.width, thumb.height], [64, 36]);
    await toolkit.save(source, `${dir}/out.jpg`, {
      format: "jpeg",
      maxWidth: 32,
    });
    const jpeg = await Deno.readFile(`${dir}/out.jpg`);
    assertEquals([jpeg[0], jpeg[1]], [0xff, 0xd8]);
    // The thumbnail's scratch file is gone.
    assertEquals([...Deno.readDirSync(dir)].map((entry) => entry.name).sort(), [
      "in.bmp",
      "out.jpg",
    ]);
  });
});
