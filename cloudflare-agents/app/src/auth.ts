// SPDX-License-Identifier: MIT
/** Bearer authentication for every request. @module */
import { ApiError } from "./protocol.ts";

/** Shorter secrets are treated as not set. */
const MIN_TOKEN_LENGTH = 16;

const digest = (text: string): Promise<ArrayBuffer> =>
  crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/**
 * Refuse a request without the right bearer token. It never reads the URL, so
 * no spelling of a path can avoid it. Comparing digests keeps the comparison
 * constant-time for tokens of any length.
 */
export async function authenticate(
  request: Request,
  secret: string | undefined,
): Promise<void> {
  if (!secret || secret.length < MIN_TOKEN_LENGTH) {
    throw new ApiError(
      500,
      "token_not_configured",
      `The app has no AGENT_TOKEN secret of ${MIN_TOKEN_LENGTH} or more characters, so it refuses every request.`,
    );
  }
  const header = request.headers.get("Authorization") ?? "";
  const [, token = ""] = /^Bearer +(\S+)$/i.exec(header) ?? [];
  const [given, expected] = await Promise.all([digest(token), digest(secret)]);
  if (!crypto.subtle.timingSafeEqual(given, expected)) {
    throw new ApiError(401, "unauthorized", "A valid bearer token is needed.");
  }
}
