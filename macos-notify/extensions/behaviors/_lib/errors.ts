// SPDX-License-Identifier: MIT
/** Typed failures raised while calling osascript. @module */

/** Base class for every failure this extension raises on purpose. */
export class NotifyError extends Error {
  override name = "NotifyError";
}

/** osascript could not be reached or timed out. */
export class NotifyTransportError extends NotifyError {
  override name = "NotifyTransportError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** osascript ran and exited nonzero with its code and detail. */
export class NotifyCommandError extends NotifyError {
  override name = "NotifyCommandError";

  constructor(
    readonly label: string,
    readonly code: number,
    readonly detail: string,
  ) {
    super(
      `${label} failed (exit ${code}): osascript refused or failed the notification.${
        detail ? ` ${detail}` : ""
      }`,
    );
  }
}
