// SPDX-License-Identifier: MIT
/**
 * Artifacts' limits for a push, and the error a code step fails with.
 *
 * @module
 */
import type { Failure } from "./protocol.ts";

/** Artifacts' limits for one push. */
export const PUSH_LIMITS = {
  bytes: 64 * 1_048_576,
  objects: 50_000,
  fileBytes: 32 * 1_048_576,
} as const;

/** Why work on code failed, in words that are safe to send and store. */
export class CodeError extends Error {
  constructor(
    readonly reason: Failure["reason"],
    message: string,
    /** Whether trying again soon may help. */
    readonly transient = false,
  ) {
    super(message);
  }
}

/** Check a push against Artifacts' limits, before any of it is sent. */
export function pushProblem(body: ArrayBuffer): CodeError | undefined {
  if (body.byteLength > PUSH_LIMITS.bytes) {
    const size = (body.byteLength / 1_048_576).toFixed(1);
    return new CodeError(
      "too_large",
      `The push is ${size} MiB, and Artifacts allows ${
        PUSH_LIMITS.bytes / 1_048_576
      } MiB per push.`,
    );
  }
  const objects = packObjects(new Uint8Array(body));
  if (objects !== undefined && objects > PUSH_LIMITS.objects) {
    return new CodeError(
      "too_large",
      `The push has ${objects} objects, and Artifacts allows ${PUSH_LIMITS.objects} per push.`,
    );
  }
  return undefined;
}

/** How many objects the push's packfile has, or undefined without one. */
function packObjects(body: Uint8Array): number | undefined {
  let at = 0;
  for (;;) {
    if (at + 4 > body.length) return undefined;
    const length = Number.parseInt(ascii(body, at, at + 4), 16);
    if (!Number.isInteger(length)) return undefined;
    if (length === 0) {
      at += 4;
      break;
    }
    if (length < 4 || at + length > body.length) return undefined;
    at += length;
  }
  if (at + 12 > body.length || ascii(body, at, at + 4) !== "PACK") {
    return undefined;
  }
  const view = new DataView(
    body.buffer,
    body.byteOffset + at,
    body.byteLength - at,
  );
  return view.getUint32(8);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}
