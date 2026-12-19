// SPDX-License-Identifier: MIT
/** Typed failures raised while capturing a window. @module */

/** Base class for every failure this extension raises on purpose. */
export class ScreenError extends Error {
  override name = "ScreenError";
}

/** A macOS command could not be reached or timed out. */
export class ScreenTransportError extends ScreenError {
  override name = "ScreenTransportError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** A macOS command ran and exited nonzero with its code and detail. */
export class ScreenCommandError extends ScreenError {
  override name = "ScreenCommandError";

  constructor(
    readonly label: string,
    readonly code: number,
    readonly detail: string,
  ) {
    super(`${label} failed (exit ${code}).${detail ? ` ${detail}` : ""}`);
  }
}

/** Screen Recording permission is missing for the process that captures. */
export class PermissionError extends ScreenError {
  override name = "PermissionError";
}
