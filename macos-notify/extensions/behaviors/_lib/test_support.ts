// SPDX-License-Identifier: MIT
/** Test doubles shared by the notifier behavior tests. @module */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import type { BehaviorContext } from "./behavior.ts";
import type { CliRequest, CliResult, CliRunner } from "./cli.ts";
import { OSASCRIPT_BINARY } from "./cli.ts";
import type { NotifyGlobalArgs } from "./schemas.ts";

/** Build a method context around queued command results. No real notification is ever shown. */
export function setup(
  replies: CliResult[] = [],
  options: { globals?: Partial<NotifyGlobalArgs> } = {},
) {
  const { globals = {} } = options;
  const globalArgs: NotifyGlobalArgs = {
    binary: OSASCRIPT_BINARY,
    timeoutMs: 15_000,
    ...globals,
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const queue = [...replies];
  const requests: CliRequest[] = [];
  const osascriptRunner: CliRunner = (request) => {
    requests.push(request);
    const reply = queue.length > 1 ? queue.shift()! : queue[0];
    if (!reply) {
      throw new Error(`Unexpected osascript call: ${request.args.join(" ")}`);
    }
    return Promise.resolve(reply);
  };
  const ctx: BehaviorContext = {
    ...context,
    globalArgs,
    osascriptRunner,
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
