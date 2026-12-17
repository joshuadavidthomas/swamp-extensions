// SPDX-License-Identifier: MIT
/** Facts that the app, the behavior, and the manifest each write down. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.14";
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import { MAX_POLL_MS } from "../extensions/behaviors/_lib/operations.ts";
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";
import {
  APP_FILES,
  NPM_FILES,
} from "../extensions/behaviors/_lib/app_files.ts";
import { behavior as deployment } from "../extensions/behaviors/deployment.ts";
import { behavior as runner } from "../extensions/behaviors/runner.ts";
import { pack, PACKED } from "./pack.ts";

const root = new URL("..", import.meta.url);
const read = (path: string) => Deno.readTextFile(new URL(path, root));

const manifest = z.object({
  version: z.string(),
  additionalFiles: z.array(z.string()),
}).parse(parse(await read("manifest.yaml")));

/** The value of an exported number in the app's contract. */
async function appConstant(name: string): Promise<number> {
  const source = await read("app/src/protocol.ts");
  const [, value] = source.match(
    new RegExp(`export const ${name} = ([\\d_]+);`),
  ) ?? [];
  assert(value, `app/src/protocol.ts has no ${name}`);
  return Number(value.replaceAll("_", ""));
}

Deno.test("the app and the behavior speak the same protocol", async () => {
  assertEquals(await appConstant("PROTOCOL_VERSION"), PROTOCOL_VERSION);
  assert(MAX_POLL_MS <= await appConstant("MAX_WAIT_MS"));
});

Deno.test("the behaviors have the manifest's version", () => {
  assertEquals(runner.version, manifest.version);
  assertEquals(deployment.version, manifest.version);
});

/** Paths of the files in an app folder, relative to `app/`. */
async function filesIn(dir: string): Promise<string[]> {
  const names = [];
  for await (
    const { name, isFile } of Deno.readDir(new URL(`app/${dir}`, root))
  ) {
    if (isFile) names.push(`${dir}/${name}`);
  }
  return names;
}

Deno.test("the manifest ships every file the app is built from, and deploy uses them", async () => {
  const npm = new Set<string>(NPM_FILES);
  const names = [
    "tsconfig.json",
    "wrangler.json",
    ...await filesIn("src"),
    ...(await filesIn("container")).filter((path) => !npm.has(path)),
  ];
  assertEquals(
    manifest.additionalFiles.filter((path) => path.startsWith("app/")).sort(),
    ["packages.json", ...names].map((name) => `app/${name}`).sort(),
  );
  assertEquals([...APP_FILES].sort(), names.sort());
});

/** The version of an npm package that a lock file installs. */
async function locked(lockFile: string, name: string): Promise<string> {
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

Deno.test("the container's agents package is the app's", async () => {
  assertEquals(
    await locked("app/container/package-lock.json", "agents"),
    await locked("app/package-lock.json", "agents"),
  );
});

Deno.test("the copy of npm's files is current; if not, run `deno task pack`", async () => {
  assertEquals(await Deno.readTextFile(PACKED), await pack());
});
