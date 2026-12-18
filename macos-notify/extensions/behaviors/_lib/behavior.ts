// SPDX-License-Identifier: MIT
/** Method plumbing shared by the notifier behavior. @module */
import type { CliRunner, NotifyOptions } from "./cli.ts";
import type { JsonRecord, NotifyGlobalArgs } from "./schemas.ts";

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** The parts of Swamp's method context this behavior uses. */
export interface BehaviorContext {
  globalArgs: NotifyGlobalArgs;
  repoDir: string;
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: Record<string, string>): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  /** Test seam that replaces the configured osascript runner. */
  osascriptRunner?: CliRunner;
}

/** Largest output accepted from one osascript run. */
export const MAX_OUTPUT_BYTES = 1_048_576;

/** Current time in the format stored records use. */
export const now = (): string => new Date().toISOString();

/** Run one osascript invocation with this behavior's settings. */
export function notifyOptions(ctx: BehaviorContext): NotifyOptions {
  return {
    binary: ctx.globalArgs.binary,
    timeoutMs: ctx.globalArgs.timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: ctx.signal,
    run: ctx.osascriptRunner,
  };
}
