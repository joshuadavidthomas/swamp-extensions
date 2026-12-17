// SPDX-License-Identifier: MIT
/** Typed failures raised by this extension. @module */

/** Base class for every failure this extension raises on purpose. */
export class ArtifactsError extends Error {
  override name = "ArtifactsError";
}

/** Cloudflare could not be reached or is unavailable; try again later. */
export class UnavailableError extends ArtifactsError {
  override name = "UnavailableError";
}

/** The Cloudflare credentials are missing or not good enough. */
export class AuthError extends ArtifactsError {
  override name = "AuthError";
}

/** The repo, namespace, or token does not exist. */
export class NotFoundError extends ArtifactsError {
  override name = "NotFoundError";
}

/** What exists is not what the caller expects, so nothing was changed. */
export class MismatchError extends ArtifactsError {
  override name = "MismatchError";
}

/** Cloudflare refused the request; the same request would be refused again. */
export class RefusedError extends ArtifactsError {
  override name = "RefusedError";

  constructor(readonly code: number | undefined, message: string) {
    super(message);
  }
}

/** The local directory cannot be sent as it is. Nothing left the machine. */
export class CheckoutError extends ArtifactsError {
  override name = "CheckoutError";
}

/** A `git` command failed. */
export class GitError extends ArtifactsError {
  override name = "GitError";

  constructor(
    readonly exitCode: number,
    readonly stderr: string,
    message: string,
  ) {
    super(message);
  }
}

/** A `git` command wrote more than was allowed. */
export class OutputLimitError extends ArtifactsError {
  override name = "OutputLimitError";
}

/** The result branch cannot be used as a change to the snapshot. */
export class ResultError extends ArtifactsError {
  override name = "ResultError";
}
