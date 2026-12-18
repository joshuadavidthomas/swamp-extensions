// SPDX-License-Identifier: MIT
/** The versions of npm packages that the app's lock files install. @module */
import { assert } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";

const root = new URL("..", import.meta.url);
const read = (path: string) => Deno.readTextFile(new URL(path, root));

/** The version of an npm package that a lock file installs. */
export async function locked(lockFile: string, name: string): Promise<string> {
  const lock = z.object({
    packages: z.record(
      z.string(),
      z.object({ version: z.string().optional() }),
    ),
  }).parse(JSON.parse(await read(lockFile)));
  const version = lock.packages[`node_modules/${name}`]?.version;
  assert(version, `${lockFile} has no ${name}`);
  return version;
}
