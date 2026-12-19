// SPDX-License-Identifier: MIT
/**
 * Thumbnails and their comparison. A sample is shrunk by `sips` to a small BMP;
 * this reads the BMP into a grayscale grid. Two grids are compared cell by
 * cell, and the result is the share of cells that changed by more than a small
 * noise level, so compression noise and a blinking cursor do not count.
 *
 * @module
 */
import { ScreenError } from "./errors.ts";
import type { ThumbnailRecord } from "./schemas.ts";

/** Grid size every sample is shrunk to, so grids always line up. */
export const THUMB_WIDTH = 64;
/** Grid height every sample is shrunk to. */
export const THUMB_HEIGHT = 36;
/** A cell differs when its brightness moved by more than this (of 255). */
export const PIXEL_NOISE = 24;

/** A grayscale grid, one byte per cell, row by row from the top. */
export interface Thumb {
  width: number;
  height: number;
  luma: Uint8Array;
}

/** Read an uncompressed or bitfield 24/32-bit BMP, as `sips` writes, into a grayscale grid. */
export function parseBmp(bytes: Uint8Array): Thumb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    throw new ScreenError("The thumbnail is not a BMP file.");
  }
  const dataAt = view.getUint32(10, true);
  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const bits = view.getUint16(28, true);
  const compression = view.getUint32(30, true);
  const height = Math.abs(rawHeight);
  if (width <= 0 || height === 0 || (bits !== 24 && bits !== 32)) {
    throw new ScreenError(
      `The thumbnail BMP is ${width}x${rawHeight} at ${bits} bits; only 24 and 32 bits are read.`,
    );
  }
  if (compression !== 0 && compression !== 3) {
    throw new ScreenError(`The thumbnail BMP uses compression ${compression}.`);
  }
  const bytesPerPixel = bits / 8;
  const rowBytes = Math.floor((bits * width + 31) / 32) * 4;
  if (dataAt + rowBytes * height > bytes.length) {
    throw new ScreenError("The thumbnail BMP is shorter than its header says.");
  }
  const masks = compression === 3 && bits === 32
    ? [
      view.getUint32(54, true),
      view.getUint32(58, true),
      view.getUint32(62, true),
    ]
    : [0x00ff0000, 0x0000ff00, 0x000000ff];
  const channel = (pixel: number, mask: number): number => {
    if (mask === 0) return 0;
    const shift = Math.clz32(mask & -mask) ^ 31;
    return (pixel & mask) >>> shift;
  };
  const luma = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const sourceRow = rawHeight > 0 ? height - 1 - y : y;
    for (let x = 0; x < width; x++) {
      const at = dataAt + sourceRow * rowBytes + x * bytesPerPixel;
      const pixel = bits === 32
        ? view.getUint32(at, true)
        : bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
      const red = channel(pixel, masks[0]);
      const green = channel(pixel, masks[1]);
      const blue = channel(pixel, masks[2]);
      luma[y * width + x] = Math.round(
        (299 * red + 587 * green + 114 * blue) / 1000,
      );
    }
  }
  return { width, height, luma };
}

/** The share of cells (0 to 1) that differ by more than `noise`. Grids of different sizes differ entirely. */
export function changedShare(
  a: Thumb,
  b: Thumb,
  noise: number = PIXEL_NOISE,
): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  let changed = 0;
  for (let i = 0; i < a.luma.length; i++) {
    if (Math.abs(a.luma[i] - b.luma[i]) > noise) changed += 1;
  }
  return a.luma.length === 0 ? 0 : changed / a.luma.length;
}

/** A grid as a record: its bytes in base64. */
export function encodeThumb(thumb: Thumb): ThumbnailRecord {
  let text = "";
  for (const byte of thumb.luma) text += String.fromCharCode(byte);
  return { width: thumb.width, height: thumb.height, data: btoa(text) };
}

/** A record back to a grid; a record whose bytes do not match its size is refused. */
export function decodeThumb(record: ThumbnailRecord): Thumb {
  const text = atob(record.data);
  if (text.length !== record.width * record.height) {
    throw new ScreenError(
      `A stored thumbnail says ${record.width}x${record.height} but holds ${text.length} cells.`,
    );
  }
  const luma = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) luma[i] = text.charCodeAt(i);
  return { width: record.width, height: record.height, luma };
}
