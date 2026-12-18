// SPDX-License-Identifier: MIT
/** Typed failures raised while calling the Hex CLI. @module */

/** Base class for every failure this extension raises on purpose. */
export class HexError extends Error {
  override name = "HexError";
}

/** The CLI could not be reached, timed out, or answered unreadably. */
export class HexTransportError extends HexError {
  override name = "HexTransportError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** The CLI ran and exited nonzero with Hex's code and detail. */
export class HexCommandError extends HexError {
  override name = "HexCommandError";

  constructor(
    readonly label: string,
    readonly code: number,
    readonly detail: string,
  ) {
    const reason = code === 3
      ? "Hex isn't running. Open Hex or run `hex start` first."
      : code === 2
      ? "Hex refused the command's arguments."
      : "Hex refused or failed the command.";
    super(
      `${label} failed (exit ${code}): ${reason}${detail ? ` ${detail}` : ""}`,
    );
  }
}
