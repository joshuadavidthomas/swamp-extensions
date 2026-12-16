// SPDX-License-Identifier: MIT
/** Typed failures raised by the T3 Code client. @module */

/** Base class for every failure this extension raises on purpose. */
export class T3CodeError extends Error {
  override name = "T3CodeError";
}

/** The server or CLI could not be reached, timed out, or answered unreadably. */
export class T3TransportError extends T3CodeError {
  override name = "T3TransportError";

  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The server refused the credential, or none was configured. */
export class T3AuthError extends T3CodeError {
  override name = "T3AuthError";
}

/** A T3 Code tool ran and reported a failure. */
export class T3ToolError extends T3CodeError {
  override name = "T3ToolError";

  constructor(
    readonly tool: string,
    readonly code: string,
    detail: string,
  ) {
    super(`${tool} failed (${code}): ${detail}`);
  }
}

/** A run is blocked until someone answers its question or approval. */
export class T3WaitingForInputError extends T3CodeError {
  override name = "T3WaitingForInputError";

  constructor(readonly threadId: string, readonly link?: string | null) {
    super(
      `Thread ${threadId} is waiting for an answer. Open ${
        link ?? "it in T3 Code"
      } to respond.`,
    );
  }
}
