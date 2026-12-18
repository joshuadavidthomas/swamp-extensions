// SPDX-License-Identifier: MIT
/** Typed failures raised while separating voices. @module */

/** Base class for every failure this extension raises on purpose. */
export class SeparatorError extends Error {
  override name = "SeparatorError";
}

/** An engine process could not run, timed out, or answered unreadably. */
export class SeparatorTransportError extends SeparatorError {
  override name = "SeparatorTransportError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** The engine ran and exited nonzero. */
export class EngineCommandError extends SeparatorError {
  override name = "EngineCommandError";

  constructor(
    readonly engine: string,
    readonly code: number,
    readonly detail: string,
  ) {
    super(
      `${engine} failed (exit ${code}).${detail ? ` ${detail}` : ""}`,
    );
  }
}

/** The WAV is missing or is not 16 kHz mono 32-bit float. */
export class AudioError extends SeparatorError {
  override name = "AudioError";
}
