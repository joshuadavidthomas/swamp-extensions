// SPDX-License-Identifier: MIT
/** Facts that the app, the image, the behavior, and the manifest each write down. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.14";
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import {
  APP_FILES,
  IMAGE_FILES,
  NPM_FILES,
} from "../extensions/behaviors/_lib/deployment.ts";
import {
  APP,
  MAX_LIFETIME_MS,
  PROTOCOL_VERSION,
} from "../extensions/behaviors/_lib/schemas.ts";
import { behavior } from "../extensions/behaviors/pool.ts";
import { pack, PACKED } from "./pack.ts";

const root = new URL("..", import.meta.url);
const read = (path: string) => Deno.readTextFile(new URL(path, root));
const json = async <T>(path: string) => JSON.parse(await read(path)) as T;

const manifest = z.object({
  name: z.string(),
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

Deno.test("the behavior has the manifest's version and type", () => {
  assertEquals(behavior.version, manifest.version);
  assertEquals(behavior.type, `${manifest.name}/pool`);
});

Deno.test("the app and the behavior speak the same protocol", async () => {
  assertEquals(await appConstant("PROTOCOL_VERSION"), PROTOCOL_VERSION);
  assertEquals(await appConstant("MAX_LIFETIME_MS"), MAX_LIFETIME_MS);
  const wrangler = await json<{ vars: Record<string, string> }>(
    "app/wrangler.json",
  );
  assertEquals(wrangler.vars.APP, APP);
});

Deno.test("the manifest ships every file the app and image are built from", async () => {
  const shipped = new Set([
    ...manifest.additionalFiles,
    ...manifest.binaries,
  ]);
  const missing = [...APP_FILES, "app/packages.json", ...IMAGE_FILES].filter(
    (path) => !shipped.has(path),
  );
  assertEquals(missing, []);
  for (const path of NPM_FILES) {
    assertEquals(
      shipped.has(`app/${path}`),
      false,
      `app/${path} ships in app/packages.json, not on its own`,
    );
  }

  for (const path of shipped) {
    const stat = await Deno.stat(new URL(path, root));
    assert(stat.isFile, `${path} is not a file`);
  }

  const appSrc: string[] = [];
  for await (const { name, isFile } of Deno.readDir(new URL("app/src", root))) {
    if (isFile) appSrc.push(`app/src/${name}`);
  }
  assertEquals(
    appSrc.sort(),
    APP_FILES.filter((path) => path.startsWith("app/src/")).sort(),
  );
  const imageFiles: string[] = [];
  for await (const { name, isFile } of Deno.readDir(new URL("image", root))) {
    if (isFile) imageFiles.push(`image/${name}`);
  }
  assertEquals(imageFiles.sort(), [...IMAGE_FILES].sort());
});

Deno.test("the npm and image pins agree everywhere they are written", async () => {
  interface Package {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }
  interface Lock {
    packages: Record<
      string,
      {
        version?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }
    >;
  }
  const pkg = await json<Package>("app/package.json");
  const lock = await json<Lock>("app/package-lock.json");
  const rootLock = lock.packages[""];
  const pinned = { ...pkg.dependencies, ...pkg.devDependencies };
  assert(Object.keys(pinned).length > 0, "app/package.json pins nothing");
  for (const [name, version] of Object.entries(pinned)) {
    assert(
      /^\d+\.\d+\.\d+$/.test(version),
      `${name} is not pinned to one version`,
    );
    const declared = rootLock?.dependencies?.[name] ??
      rootLock?.devDependencies?.[name];
    assertEquals(declared, version, `${name} in package-lock.json`);
    assertEquals(
      lock.packages[`node_modules/${name}`]?.version,
      version,
      `${name} installed version in package-lock.json`,
    );
  }

  interface DenoLockPackage {
    integrity?: string;
    dependencies?: Record<string, string>;
    bin?: boolean | Record<string, string>;
  }
  interface DenoLock {
    specifiers?: Record<string, string>;
    npm?: Record<string, DenoLockPackage>;
  }
  const denoLock = await json<DenoLock>("deno.lock");
  for (
    const [specifier, version] of Object.entries(denoLock.specifiers ?? {})
  ) {
    if (!specifier.startsWith("npm:")) continue;
    const [, name] = /^npm:((?:@[^/]+\/)?[^@]+)@/.exec(specifier) ?? [];
    assert(name, `${specifier} has no package name`);
    assert(
      denoLock.npm?.[`${name}@${version}`] !== undefined,
      `${specifier} resolves to ${version}, which deno.lock does not pin`,
    );
  }
  const denoZod = denoLock.specifiers?.["npm:zod@4"];
  assert(denoZod, "deno.lock does not pin zod");
  assertEquals(
    denoZod,
    lock.packages["node_modules/zod"]?.version,
    "zod in deno.lock and app/package-lock.json",
  );

  const wrangler = await json<{ vars: Record<string, string> }>(
    "app/wrangler.json",
  );
  const { SWAMP_VERSION, CODEX_VERSION, CLAUDE_VERSION } = wrangler.vars;
  const dockerfile = await read("image/Dockerfile");
  const swarmImage = /^ARG SWAMP_IMAGE=(\S+)/m.exec(dockerfile)?.[1];
  assert(swarmImage, "image/Dockerfile has no SWAMP_IMAGE");
  assertEquals(
    swarmImage.split("@")[0],
    `swampclub/swamp:${SWAMP_VERSION}`,
  );
  const env = /^ENV CODEX_VERSION=(\S+) CLAUDE_VERSION=(\S+)/m.exec(dockerfile);
  assertEquals(env?.slice(1), [CODEX_VERSION, CLAUDE_VERSION]);
  for (const arch of ["arm64", "x64"]) {
    assert(
      dockerfile.includes(
        `@openai/codex/-/codex-${CODEX_VERSION}-linux-${arch}.tgz`,
      ),
      `image/Dockerfile does not fetch Codex ${CODEX_VERSION} for ${arch}`,
    );
    assert(
      dockerfile.includes(
        `/claude-code-releases/${CLAUDE_VERSION}/linux-${arch}/claude`,
      ),
      `image/Dockerfile does not fetch Claude Code ${CLAUDE_VERSION} for ${arch}`,
    );
  }
});

Deno.test("the copy of npm's files is current; if not, run `deno task pack`", async () => {
  assertEquals(await Deno.readTextFile(PACKED), await pack());
});
