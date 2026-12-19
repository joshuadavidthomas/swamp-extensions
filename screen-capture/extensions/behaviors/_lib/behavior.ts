// SPDX-License-Identifier: MIT
/** Method plumbing shared by the screen behavior. @module */
import type { CliRunner } from "./cli.ts";
import type { PermissionProbe } from "./permission.ts";
import type { JsonRecord, ScreenGlobalArgs } from "./schemas.ts";
import type { Toolkit } from "./capture.ts";

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** A stored record another method of this definition (or another definition) wrote. */
export interface DataRow {
  name: string;
  attributes: JsonRecord;
}

/** The parts of Swamp's method context this behavior uses. */
export interface BehaviorContext {
  globalArgs: ScreenGlobalArgs;
  definition: { name: string };
  repoDir: string;
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: Record<string, string | number>): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  readModelData(modelName: string, specName?: string): Promise<DataRow[]>;
  /** Test seam that replaces every external command. */
  commandRunner?: CliRunner;
  /** Test seam that replaces the whole capture toolkit (windows, screencapture, sips). */
  toolkit?: Toolkit;
  /** Test seam for the clock, in epoch milliseconds. */
  clock?: () => number;
  /** Test seam that replaces the wait between samples. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam that replaces the Screen Recording probe. */
  permissionProbe?: PermissionProbe;
}

/** Current time in the format stored records use. */
export const now = (): string => new Date().toISOString();
