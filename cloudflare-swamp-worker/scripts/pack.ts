// SPDX-License-Identifier: MIT
/**
 * Writes `app/packages.json`, a copy of the app's npm files. Swamp leaves files
 * with npm's names out of a published extension, and a deployment needs them to
 * install exactly the locked packages.
 *
 *   deno task pack     # after every change of the npm files
 *
 * @module
 */
import { NPM_FILES } from "../extensions/behaviors/_lib/deployment.ts";

const app = new URL("../app/", import.meta.url);
/** The copy, as a file. */
export const PACKED = new URL("packages.json", app);

/** The copy's content, as it should be now. */
export async function pack(): Promise<string> {
  const files = NPM_FILES.map(async (path) => [
    path,
    JSON.parse(await Deno.readTextFile(new URL(path, app))),
  ]);
  const packed = Object.fromEntries(await Promise.all(files));
  return JSON.stringify(packed, null, 1) + "\n";
}

if (import.meta.main) await Deno.writeTextFile(PACKED, await pack());
