// SPDX-License-Identifier: MIT
/** Method plumbing shared by the Hex behavior. @module */
import type { CliRunner, HexOptions } from "./cli.ts";
import type { HexGlobalArgs, JsonRecord } from "./schemas.ts";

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
  globalArgs: HexGlobalArgs;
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
  /** Test seam that replaces the configured Hex command runner. */
  hexRunner?: CliRunner;
}

/** Largest output accepted from one Hex command. */
export const MAX_OUTPUT_BYTES = 67_108_864;

/** Current time in the format stored records use. */
export const now = (): string => new Date().toISOString();

/** Run one Hex command with this behavior's settings. */
export function hexOptions(ctx: BehaviorContext): HexOptions {
  return {
    binary: ctx.globalArgs.binary,
    timeoutMs: ctx.globalArgs.timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: ctx.signal,
    run: ctx.hexRunner,
  };
}
