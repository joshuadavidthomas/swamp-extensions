// SPDX-License-Identifier: MIT
/** The parts of Swamp's method context that the behaviors use. @module */
import type { JsonRecord } from "./schemas.ts";

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** What every method gets, whatever its behavior is configured with. */
export interface BaseContext<Globals> {
  globalArgs: Globals;
  definition: { id: string; name: string };
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: JsonRecord): void;
    warning(message: string, properties?: JsonRecord): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
    options?: { tags: Record<string, string> },
  ): Promise<DataHandle>;
  readModelData(
    behavior: string,
    spec: string,
  ): Promise<{ attributes: unknown }[]>;
}
