// SPDX-License-Identifier: MIT
/** Facts that the app, the behavior, and the manifest each write down. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.14";
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import { MAX_POLL_MS } from "../extensions/behaviors/_lib/operations.ts";
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";
import { behavior } from "../extensions/behaviors/runner.ts";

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

Deno.test("the behavior has the manifest's version", () => {
  assertEquals(behavior.version, manifest.version);
});

Deno.test("the manifest ships every file the app is built from", async () => {
  const names = [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "wrangler.json",
  ];
  for await (const { name } of Deno.readDir(new URL("app/src", root))) {
    names.push(`src/${name}`);
  }
  assertEquals(
    manifest.additionalFiles.filter((path) => path.startsWith("app/")).sort(),
    names.map((name) => `app/${name}`).sort(),
  );
});
