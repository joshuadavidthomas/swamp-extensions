// SPDX-License-Identifier: MIT
/**
 * The exit codes of `image/entrypoint`. A Durable Object cannot read its
 * container's output, so they are all it learns about a failed start.
 *
 * @module
 */
import type { StartupReason } from "./protocol.ts";

export const STARTUP_EXITS: ReadonlyMap<number, StartupReason> = new Map([
  [101, "not_isolated"],
  [102, "serve_unreachable"],
  [103, "not_a_serve"],
  [104, "serve_without_auth"],
  [105, "serve_behind_login"],
  [106, "token_refused"],
  [107, "label_conflict"],
  [108, "protocol_mismatch"],
  [109, "not_enrolled"],
]);
