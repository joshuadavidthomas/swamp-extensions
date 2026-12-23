// SPDX-License-Identifier: MIT
/** Test doubles shared by the screen behavior tests. @module */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import type { BehaviorContext, DataRow } from "./behavior.ts";
import type { Toolkit } from "./capture.ts";
import type { CliRequest, CliResult, CliRunner } from "./cli.ts";
import type { ScreenGlobalArgs } from "./schemas.ts";
import { type Thumb, THUMB_HEIGHT, THUMB_WIDTH } from "./thumbs.ts";

/** The documented defaults of a definition. */
export function globals(
  overrides: Partial<ScreenGlobalArgs> = {},
): ScreenGlobalArgs {
  return {
    dir: "/frames",
    app: "Microsoft Teams",
    everySeconds: 5,
    changedShare: 0.2,
    settledShare: 0.05,
    minGapSeconds: 15,
    maxFrames: 120,
    format: "jpeg",
    maxWidth: 1600,
    keepAll: false,
    ...overrides,
  };
}

/** A grid of one brightness, with the first `bright` cells (row by row) set to 255. */
export function grid(bright: number, base = 0): Thumb {
  const luma = new Uint8Array(THUMB_WIDTH * THUMB_HEIGHT).fill(base);
  luma.fill(255, 0, bright);
  return { width: THUMB_WIDTH, height: THUMB_HEIGHT, luma };
}

/** Cells in a grid: a share of them as a count. */
export const CELLS = THUMB_WIDTH * THUMB_HEIGHT;

/** A grid in which `share` of the cells are bright; distinct shares give distinct "slides". */
export function slide(share: number): Thumb {
  return grid(Math.round(CELLS * share));
}

/** A BMP as `sips` writes it for a grid: 32 bits, BITFIELDS, top-down. */
export function bmpBytes(
  thumb: Thumb,
  options: { bottomUp?: boolean; bits?: 24 | 32 } = {},
): Uint8Array {
  const { bottomUp = false, bits = 32 } = options;
  const rowBytes = Math.floor((bits * thumb.width + 31) / 32) * 4;
  const dataAt = 14 + 124;
  const bytes = new Uint8Array(dataAt + rowBytes * thumb.height);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, dataAt, true);
  view.setUint32(14, 124, true);
  view.setInt32(18, thumb.width, true);
  view.setInt32(22, bottomUp ? thumb.height : -thumb.height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, bits, true);
  view.setUint32(30, bits === 32 ? 3 : 0, true);
  view.setUint32(54, 0x00ff0000, true);
  view.setUint32(58, 0x0000ff00, true);
  view.setUint32(62, 0x000000ff, true);
  for (let y = 0; y < thumb.height; y++) {
    const row = bottomUp ? thumb.height - 1 - y : y;
    for (let x = 0; x < thumb.width; x++) {
      const value = thumb.luma[y * thumb.width + x];
      const at = dataAt + row * rowBytes + x * (bits / 8);
      bytes[at] = value;
      bytes[at + 1] = value;
      bytes[at + 2] = value;
      if (bits === 32) bytes[at + 3] = 255;
    }
  }
  return bytes;
}

/** Run a test with a temporary frames folder, then remove it. */
export async function withTempDir(
  test: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "screen-capture-test-" });
  try {
    await test(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A toolkit that plays back scripted grids: each `capture` writes the next scripted name into the file, and `thumbnail` looks it up. */
export function scriptedToolkit(
  windows: Awaited<ReturnType<Toolkit["listWindows"]>>,
  script: Thumb[],
  options: { failAt?: number } = {},
) {
  const calls: string[] = [];
  let taken = 0;
  const toolkit: Toolkit = {
    listWindows(app) {
      calls.push(`list ${app}`);
      return Promise.resolve(windows);
    },
    async capture(windowId, to) {
      calls.push(`capture ${windowId}`);
      if (options.failAt === taken) throw new Error("the window is gone");
      await Deno.writeTextFile(to, `sample ${taken}`);
      taken += 1;
    },
    async captureRegion({ x, y, width, height }, to) {
      calls.push(`captureRegion ${x},${y},${width},${height}`);
      if (options.failAt === taken) throw new Error("the window is gone");
      await Deno.writeTextFile(to, `sample ${taken}`);
      taken += 1;
    },
    async thumbnail(path) {
      const index = Number(
        /sample (\d+)/.exec(await Deno.readTextFile(path))?.[1],
      );
      return script[Math.min(index, script.length - 1)];
    },
    async save(from, to, { format, maxWidth }) {
      calls.push(`save ${format} ${maxWidth}`);
      await Deno.writeTextFile(to, `frame of ${await Deno.readTextFile(from)}`);
    },
  };
  return { toolkit, calls };
}

/** A clock that only moves when the code sleeps, so a 50 second burst takes no time. */
export function fakeTime(startMs = 1_766_000_000_000) {
  let at = startMs;
  return {
    clock: () => at,
    sleep: (ms: number) => {
      at += ms;
      return Promise.resolve();
    },
    advance: (ms: number) => {
      at += ms;
    },
  };
}

/** Build a method context around scripted seams and prior data. No real screen is touched. */
export function setup(
  options: {
    globals?: Partial<ScreenGlobalArgs>;
    toolkit?: Toolkit;
    rows?: Record<string, DataRow[]>;
    replies?: CliResult[];
    time?: ReturnType<typeof fakeTime>;
  } = {},
) {
  const globalArgs = globals(options.globals);
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const requests: CliRequest[] = [];
  const queue = [...(options.replies ?? [])];
  const commandRunner: CliRunner = (request) => {
    requests.push(request);
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    if (!reply) {
      throw new Error(
        `Unexpected command: ${request.bin} ${request.args.join(" ")}`,
      );
    }
    return Promise.resolve(reply);
  };
  const time = options.time ?? fakeTime();
  const ctx: BehaviorContext = {
    ...context,
    globalArgs,
    definition: { name: "screen" },
    readModelData: (model, spec) =>
      Promise.resolve(options.rows?.[`${model}/${spec}`] ?? []),
    commandRunner,
    toolkit: options.toolkit,
    clock: time.clock,
    sleep: time.sleep,
  };
  return {
    ctx,
    requests,
    time,
    written: () =>
      getWrittenResources().map(({ specName, name, data }) => ({
        specName,
        name,
        data,
      })),
  };
}
