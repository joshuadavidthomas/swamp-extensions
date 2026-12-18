// SPDX-License-Identifier: MIT
/** Test doubles shared by the Hex behavior tests. @module */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import type { BehaviorContext } from "./behavior.ts";
import type { CliRequest, CliResult, CliRunner } from "./cli.ts";
import { HEX_BINARY } from "./cli.ts";
import type { HexGlobalArgs } from "./schemas.ts";

/** Build a method context around queued command results. */
export function setup(
  replies: CliResult[] = [],
  options: { globals?: Partial<HexGlobalArgs> } = {},
) {
  const { globals = {} } = options;
  const globalArgs: HexGlobalArgs = {
    binary: HEX_BINARY,
    timeoutMs: 300_000,
    ...globals,
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const queue = [...replies];
  const requests: CliRequest[] = [];
  const hexRunner: CliRunner = (request) => {
    requests.push(request);
    const reply = queue.length > 1 ? queue.shift()! : queue[0];
    if (!reply) {
      throw new Error(`Unexpected hex call: ${request.args.join(" ")}`);
    }
    return Promise.resolve(reply);
  };
  const ctx: BehaviorContext = {
    ...context,
    globalArgs,
    hexRunner,
  };
  return {
    ctx,
    requests,
    written: () =>
      getWrittenResources().map(({ specName, name, data }) => ({
        specName,
        name,
        data,
      })),
  };
}
