// SPDX-License-Identifier: MIT
/** Typed failures raised by this extension. @module */

/** Base class for every failure this extension raises on purpose. */
export class CloudflareAgentsError extends Error {
  override name = "CloudflareAgentsError";
}

/** The app could not be reached or is unavailable; the request may be retried. */
export class UnavailableError extends CloudflareAgentsError {
  override name = "UnavailableError";
}

/** The app refused the token, or has none to compare it with. */
export class AuthError extends CloudflareAgentsError {
  override name = "AuthError";
}

/** The address answers, but not as a compatible app. */
export class IncompatibleAppError extends CloudflareAgentsError {
  override name = "IncompatibleAppError";
}

/** The app refused the request; the same request would be refused again. */
export class RefusedError extends CloudflareAgentsError {
  override name = "RefusedError";

  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** The app has no operation with this id. */
export class UnknownOperationError extends CloudflareAgentsError {
  override name = "UnknownOperationError";
}

/** The app finished the operation without an answer. */
export class UnansweredError extends CloudflareAgentsError {
  override name = "UnansweredError";
}

/** The run's code could not be cloned or pushed; a retry can go on from there. */
export class CodeFailedError extends CloudflareAgentsError {
  override name = "CodeFailedError";
}

/** The wait ran out of time; the operation carries on and can be resumed. */
export class StillRunningError extends CloudflareAgentsError {
  override name = "StillRunningError";
}
