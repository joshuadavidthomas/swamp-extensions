// SPDX-License-Identifier: MIT
/** Typed failures raised by this extension. @module */

/** Base class for every failure this extension raises on purpose. */
export class PoolError extends Error {
  override name = "PoolError";
}

/** The app could not be reached or is unavailable; the request may be retried. */
export class UnavailableError extends PoolError {
  override name = "UnavailableError";
}

/** The app refused the token, or has none to compare it with. */
export class AuthError extends PoolError {
  override name = "AuthError";
}

/** The address answers, but not as a compatible app. */
export class IncompatibleAppError extends PoolError {
  override name = "IncompatibleAppError";
}

/** The app refused the request; the same request would be refused again. */
export class RefusedError extends PoolError {
  override name = "RefusedError";

  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** serve is set up in a way that would expose secrets or break workers. */
export class ServeConfigError extends PoolError {
  override name = "ServeConfigError";
}

/** A worker never connected, or ended before it could be used. */
export class WorkerFailedError extends PoolError {
  override name = "WorkerFailedError";
}

/** Cloudflare's API refused or failed a request. */
export class CloudflareError extends PoolError {
  override name = "CloudflareError";
}

/** A program that a method runs is missing or failed. */
export class CommandError extends PoolError {
  override name = "CommandError";
}
