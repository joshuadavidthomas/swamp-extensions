// SPDX-License-Identifier: MIT
/** Method plumbing shared by the voice separator. @module */
import type { ProcessRunner } from "./process.ts";
import type { JsonRecord, SeparatorGlobalArgs } from "./schemas.ts";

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
  globalArgs: SeparatorGlobalArgs;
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
  /** Test seam that replaces the process runner. */
  processRunner?: ProcessRunner;
}

/** Largest output accepted from one engine process. */
export const MAX_OUTPUT_BYTES = 67_108_864;

/** Current time in the format stored records use. */
export const now = (): string => new Date().toISOString();
