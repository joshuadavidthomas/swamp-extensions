import { expect, test } from "bun:test";
import { fromBase64, jp2AsPdf, jp2Size, kindOf, sizeText } from "./decode.ts";

const jp2 = new Uint8Array(200);
jp2.set([0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20]);
jp2.set([0xff, 0x4f, 0xff, 0x51, 0, 47, 0, 0], 85);
// Size 3000 by 4000, starting 10 across and 20 down.
jp2.set([0, 0, 0x0b, 0xc2, 0, 0, 0x0f, 0xb4, 0, 0, 0, 10, 0, 0, 0, 20], 93);

test("a file is what its first bytes say", () => {
  expect(kindOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("picture");
  expect(kindOf(new TextEncoder().encode("%PDF-1.4"))).toBe("pdf");
  expect(kindOf(jp2)).toBe("jp2");
  expect(kindOf(new Uint8Array([0x49, 0x49, 0x2a, 0]))).toBe("tiff");
  expect(kindOf(new TextEncoder().encode("ID3\u0004"))).toBe("sound");
  expect(kindOf(new Uint8Array([0xff, 0xfb, 0x90, 0]))).toBe("sound");
  expect(kindOf(new TextEncoder().encode("<html>"))).toBe("unknown");
  expect([...fromBase64("AP+A")]).toEqual([0, 255, 128]);
});

test("a JPEG 2000 picture becomes a PDF whose table points at its objects", () => {
  expect(jp2Size(jp2)).toEqual({ width: 3000, height: 4000 });
  const text = new TextDecoder("latin1").decode(jp2AsPdf(jp2));
  const table = Number(text.match(/startxref\n(\d+)/)![1]);
  expect(text.slice(table, table + 4)).toBe("xref");
  const offsets = [...text.matchAll(/^(\d{10}) 00000 n /gm)]
    .map((m) => Number(m[1]));
  expect(offsets.length).toBe(5);
  offsets.forEach((offset, i) =>
    expect(text.slice(offset, offset + 7)).toBe(`${i + 1} 0 obj`)
  );
  expect(() => jp2AsPdf(new Uint8Array(100))).toThrow("no size");
});

test("sizes", () => {
  expect([10, 20_000, 2_500_000, 80_000_000].map(sizeText))
    .toEqual(["1 KB", "20 KB", "2.4 MB", "76 MB"]);
});
