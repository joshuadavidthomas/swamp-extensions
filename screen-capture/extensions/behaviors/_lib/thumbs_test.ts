// SPDX-License-Identifier: MIT
import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.14";
import { ScreenError } from "./errors.ts";
import { bmpBytes, grid } from "./test_support.ts";
import { decodeThumb, encodeThumb, parseBmp, THUMB_WIDTH } from "./thumbs.ts";

Deno.test("a 32-bit top-down BMP reads back to the same grid", () => {
  const source = grid(100, 40);
  assertEquals(parseBmp(bmpBytes(source)).luma, source.luma);
});

Deno.test("a bottom-up BMP is flipped to read from the top", () => {
  const source = grid(THUMB_WIDTH * 2, 10);
  assertEquals(
    parseBmp(bmpBytes(source, { bottomUp: true })).luma,
    source.luma,
  );
});

Deno.test("a 24-bit BMP with row padding reads back", () => {
  const source = {
    width: 3,
    height: 2,
    luma: new Uint8Array([0, 128, 255, 10, 20, 30]),
  };
  const parsed = parseBmp(bmpBytes(source, { bits: 24 }));
  assertEquals([parsed.width, parsed.height], [3, 2]);
  assertEquals(parsed.luma, source.luma);
});

Deno.test("colour becomes brightness", () => {
  const bytes = bmpBytes({ width: 1, height: 1, luma: new Uint8Array([0]) });
  const at = 14 + 124;
  // BGRA: pure red is (0, 0, 255).
  bytes[at] = 0;
  bytes[at + 1] = 0;
  bytes[at + 2] = 255;
  assertEquals(parseBmp(bytes).luma[0], 76);
});

Deno.test("something that is not a usable BMP is refused", () => {
  assertThrows(() => parseBmp(new Uint8Array(10)), ScreenError, "not a BMP");
  const truncated = bmpBytes(grid(0)).slice(0, 200);
  assertThrows(() => parseBmp(truncated), ScreenError, "shorter");
  const indexed = bmpBytes(grid(0));
  new DataView(indexed.buffer).setUint16(28, 8, true);
  assertThrows(() => parseBmp(indexed), ScreenError, "only 24 and 32 bits");
});

Deno.test("a grid survives being stored and read back", () => {
  const source = grid(500, 3);
  const record = encodeThumb(source);
  assertEquals(record.width, source.width);
  assertEquals(decodeThumb(record), source);
  assertThrows(
    () => decodeThumb({ ...record, width: record.width + 1 }),
    ScreenError,
    "holds",
  );
});
