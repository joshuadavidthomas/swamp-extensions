// SPDX-License-Identifier: MIT
/**
 * The committed record of what the extension uses of T3 Code, in `spec/`.
 * @module
 */
import {
  isObject,
  type Json,
  type JsonObject,
  parseObject,
} from "../../scripts/spec_report.ts";
import type { Release } from "./throwaway.ts";

export const PARTS = ["tools", "commands", "api", "events"] as const;
export type Part = typeof PARTS[number];
/** Everything recorded from one release. Each part maps a label to a record. */
export type Snapshot = { release: Release } & Record<Part, JsonObject>;

const FOLDER = new URL("../spec/", import.meta.url);
/** A snapshot is far smaller, so a larger file is not one. */
const MAX_BYTES = 8_000_000;

/** Reject a record that is not whole, so it cannot pass for drift. */
export function parseSnapshot(value: JsonObject, source: string): Snapshot {
  const { release } = value;
  const version = isObject(release) ? String(release.version) : "";
  const commit = isObject(release) ? String(release.commit) : "";
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${source} names no T3 Code release.`);
  }
  const part = (name: Part): JsonObject => {
    const found = value[name];
    if (isObject(found) && Object.keys(found).length) return found;
    throw new Error(`${source} records no ${name}.`);
  };
  return {
    release: { version, commit },
    tools: part("tools"),
    commands: part("commands"),
    api: part("api"),
    events: part("events"),
  };
}

const format = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;

/** Read a snapshot that `writeRecord` stored in one file. */
export async function readRecord(path: string): Promise<Snapshot> {
  const { size } = await Deno.stat(path);
  if (size > MAX_BYTES) throw new Error(`${path} is too large.`);
  return parseSnapshot(
    parseObject(await Deno.readTextFile(path), path),
    path,
  );
}
export async function writeRecord(
  path: string,
  snapshot: Snapshot,
): Promise<void> {
  await Deno.writeTextFile(path, format(snapshot));
}

export async function readSnapshot(): Promise<Snapshot> {
  const read = async (name: string) =>
    parseObject(
      await Deno.readTextFile(new URL(`${name}.json`, FOLDER)),
      `spec/${name}.json`,
    );
  const parts = await Promise.all(
    ["release", ...PARTS].map(async (name) => [name, await read(name)]),
  );
  return parseSnapshot(Object.fromEntries(parts), "spec/");
}
export async function writeSnapshot(snapshot: Snapshot): Promise<void> {
  await Deno.mkdir(FOLDER, { recursive: true });
  for (const name of ["release", ...PARTS] as const) {
    await Deno.writeTextFile(
      new URL(`${name}.json`, FOLDER),
      format(snapshot[name as Part | "release"]),
    );
  }
}
