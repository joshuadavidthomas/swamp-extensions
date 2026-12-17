// SPDX-License-Identifier: MIT
/** The parts of Swamp and of this process that the behavior uses. @module */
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

/** The behavior's configuration. */
export interface Globals {
  appName: string;
  url?: string;
  token: string;
  serveUrl: string;
  serveHeaders?: Record<string, string>;
  tokenVault: string;
  accountId?: string;
  apiToken?: string;
  timeoutMs: number;
}

/** A call of another behavior's method in the same process. */
export interface ModelCall {
  definition?: string;
  modelType?: string;
  name?: string;
  method: string;
  arguments?: JsonRecord;
}

/** The parts of Swamp's method context this behavior uses. */
export interface BehaviorContext {
  globalArgs: Globals;
  definition: { id: string; name: string };
  repoDir: string;
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: JsonRecord): void;
    warning(message: string, properties?: JsonRecord): void;
  };
  vaultService: {
    get(vault: string, key: string): Promise<string>;
    delete(vault: string, key: string): Promise<void>;
  };
  runModel(
    call: ModelCall,
  ): Promise<{ ok: true } | { ok: false; error: { message: string } }>;
  queryData(query: string): Promise<{ attributes?: unknown }[]>;
  readModelData(
    behavior: string,
    spec: string,
  ): Promise<{ attributes: unknown }[]>;
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  /** Path of a file that the manifest ships. */
  extensionFile(path: string): string;
}

/** This process, which is serve itself for a step without placement. */
export interface Host {
  args: readonly string[];
  env(name: string): string | undefined;
}

/** The process the method runs in. */
export const thisProcess: Host = {
  args: Deno.args,
  env: (name) => Deno.env.get(name),
};

/** The time, as records have it. */
export const now = (): string => new Date().toISOString();
