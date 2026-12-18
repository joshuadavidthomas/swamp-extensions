// SPDX-License-Identifier: MIT
/** The app that ships with the extension, as files to deploy. @module */
import { CloudflareAgentsError } from "./errors.ts";
import { JsonObject, MADE_BY } from "./schemas.ts";

/** Plain variable of a Worker that says which behavior made it. */
export const MARKER = "SWAMP_DEPLOYMENT";
/** The variable's value for one behavior. */
export const markerOf = (owner: string): string => `${MADE_BY}:${owner}`;

/** The container application's name for a Worker. */
export const containerName = (workerName: string): string =>
  `${workerName}-piagent`;

/** npm's files, which ship together in `app/packages.json`. */
export const NPM_FILES = [
  "package.json",
  "package-lock.json",
] as const;

/** Every other file the app is built from, relative to `app/`. */
export const APP_FILES = [
  "cloudflare.config.ts",
  "container/Dockerfile",
  "src/agent.ts",
  "src/auth.ts",
  "src/code.ts",
  "src/env.d.ts",
  "src/index.ts",
  "src/pi.ts",
  "src/protocol.ts",
  "src/remote.ts",
  "src/workspace.ts",
  "tsconfig.json",
  "vite.config.ts",
] as const;

/** Where the app's container image comes from. */
export type ContainerImage =
  | { kind: "dockerfile"; path?: string }
  | { kind: "reference"; reference: string };

const IMAGE_REFERENCE = new RegExp(
  "^(?:(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?" +
    "(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*(?::[0-9]+)?)/)?" +
    "(?:[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*" +
    "(?:/[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*)*)" +
    "(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?" +
    "(?:@sha256:[a-f0-9]{64})?$",
);

/** Whether a value looks like a container image reference. */
export function looksLikeImageReference(value: string): boolean {
  if (/\s/.test(value) || value.startsWith("-")) return false;
  if (!/[/:@]/.test(value)) return false;
  return IMAGE_REFERENCE.test(value);
}

/** Resolve the caller's container image argument, or the shipped Dockerfile. */
export async function resolveContainerImage(
  value: string | undefined,
): Promise<ContainerImage> {
  if (value === undefined) return { kind: "dockerfile" };
  const stat = await Deno.stat(value).catch(() => undefined);
  if (stat?.isFile) {
    return { kind: "dockerfile", path: await Deno.realPath(value) };
  }
  if (stat !== undefined) {
    throw new CloudflareAgentsError(
      `containerImage ${value} is a directory, not a Dockerfile. Give the path to a Dockerfile or an image reference.`,
    );
  }
  if (looksLikeImageReference(value)) {
    return { kind: "reference", reference: value };
  }
  throw new CloudflareAgentsError(
    `containerImage ${value} is neither a Dockerfile that exists nor an image reference. Give the path to your Dockerfile or an image reference such as registry.example.com/name:tag.`,
  );
}

/** Put the app in `dir`. */
export async function writeApp(
  dir: string,
  extensionFile: (path: string) => string,
): Promise<void> {
  for (const path of APP_FILES) {
    const target = `${dir}/${path}`;
    await Deno.mkdir(target.slice(0, target.lastIndexOf("/")), {
      recursive: true,
    });
    // Read and written, so an installed file's permissions do not matter.
    const content = await Deno.readFile(extensionFile(`app/${path}`));
    await Deno.writeFile(target, content);
  }
  const packed = JsonObject.parse(
    JSON.parse(await Deno.readTextFile(extensionFile("app/packages.json"))),
  );
  for (const path of NPM_FILES) {
    await Deno.writeTextFile(
      `${dir}/${path}`,
      JSON.stringify(packed[path], null, 2),
    );
  }
}
