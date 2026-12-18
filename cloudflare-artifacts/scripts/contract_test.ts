// SPDX-License-Identifier: MIT
/** Facts about Swamp and the manifest that the code depends on. */
import { assert } from "jsr:@std/assert@1.0.14";
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import { extension } from "../extensions/behaviors/artifacts.ts";

const root = new URL("..", import.meta.url);

const manifest = z.object({
  behaviors: z.array(z.string()),
  workflows: z.array(z.string()),
  dependencies: z.array(z.string()),
  additionalFiles: z.array(z.string()),
}).parse(parse(await Deno.readTextFile(new URL("manifest.yaml", root))));

Deno.test("the manifest depends on the package of the extended type and @swamp/git", () => {
  assert(manifest.dependencies.includes("@swamp/cloudflare/artifacts"));
  assert(manifest.dependencies.includes("@swamp/git"));
  assert(extension.type.startsWith("@swamp/cloudflare/artifacts/"));
});

Deno.test("every file in the manifest exists", async () => {
  for (
    const path of [
      ...manifest.behaviors,
      ...manifest.workflows,
      ...manifest.additionalFiles,
    ]
  ) {
    assert((await Deno.stat(new URL(path, root))).isFile, path);
  }
});

Deno.test("no method makes Swamp forget all repos", () => {
  for (const [name, { kind }] of Object.entries(extension.methods[0])) {
    assert(!["delete"].includes(kind), name);
  }
});
