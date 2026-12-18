// SPDX-License-Identifier: MIT
/** The versions of npm packages that the app's lock file installs. @module */
import { assert } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";

/** Reads a file path relative to the extension's root. */
export type Reader = (path: string) => Promise<string>;

const root = new URL("..", import.meta.url);
const read: Reader = (path) => Deno.readTextFile(new URL(path, root));

/** The version of an npm package that a lock file installs. */
export async function locked(
  lockFile: string,
  name: string,
  reader: Reader = read,
): Promise<string> {
  const lock = z.object({
    packages: z.record(
      z.string(),
      z.object({ version: z.string().optional() }),
    ),
  }).parse(JSON.parse(await reader(lockFile)));
  const version = lock.packages[`node_modules/${name}`]?.version;
  assert(version, `${lockFile} has no ${name}`);
  return version;
}
