// SPDX-License-Identifier: MIT
/** Facts that the app, the behavior, and the manifest each write down. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.14";
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import { MAX_POLL_MS } from "../extensions/behaviors/_lib/operations.ts";
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";
import { APP_FILES } from "../extensions/behaviors/_lib/app_files.ts";
import { behavior as deployment } from "../extensions/behaviors/deployment.ts";
import { behavior as runner } from "../extensions/behaviors/runner.ts";
import { pack, PACKED } from "./pack.ts";

const root = new URL("..", import.meta.url);
const read = (path: string) => Deno.readTextFile(new URL(path, root));

const manifest = z.object({
  version: z.string(),
  additionalFiles: z.array(z.string()),
  binaries: z.array(z.string()).default([]),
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
  const names = [
    "cloudflare.config.ts",
    "container/Dockerfile",
    "tsconfig.json",
    "vite.config.ts",
    ...await filesIn("src"),
  ];
  assertEquals(
    manifest.additionalFiles.filter((path) => path.startsWith("app/")).sort(),
    [
      "packages.json",
      ...names.filter((name) => name !== "container/Dockerfile"),
    ].map((name) => `app/${name}`).sort(),
  );
  assertEquals(manifest.binaries, ["app/container/Dockerfile"]);
  assertEquals([...APP_FILES].sort(), names.sort());
});

Deno.test("the app pins cf and the Cloudflare Vite plugin", async () => {
  const pkg = JSON.parse(await read("app/package.json")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  assertEquals(all.cf, "1.2.0");
  assertEquals(all["@cloudflare/vite-plugin"], "2.2.0");
  const config = await read("app/cloudflare.config.ts");
  assert(config.includes("defineContainer"));
  assert(config.includes("bindings.artifacts"));
});

Deno.test("the copy of npm's files is current; if not, run `deno task pack`", async () => {
  assertEquals(await Deno.readTextFile(PACKED), await pack());
});
