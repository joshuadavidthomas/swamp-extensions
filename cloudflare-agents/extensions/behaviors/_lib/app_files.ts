// SPDX-License-Identifier: MIT
/** The app that ships with the extension, as files to deploy. @module */
import { z } from "npm:zod@4";
import { JsonObject, MADE_BY } from "./schemas.ts";

/** Plain variable of a Worker that says which behavior made it. */
export const MARKER = "SWAMP_DEPLOYMENT";
/** The variable's value for one behavior. */
export const markerOf = (owner: string): string => `${MADE_BY}:${owner}`;

/** npm's files, which ship together in `app/packages.json`. */
export const NPM_FILES = [
  "package.json",
  "package-lock.json",
] as const;

/** Every other file the app is built from, relative to `app/`. */
export const APP_FILES = [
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
  "wrangler.json",
] as const;

/** What a deployment changes in the app's own configuration. */
export interface AppSettings {
  workerName: string;
  /** Id of the behavior that deploys it. */
  owner: string;
  /** Plain variables; undefined ones keep the app's default. */
  vars: Record<string, string | undefined>;
  /** Names of the secrets it gets: Wrangler passes on only those it expects. */
  secrets: string[];
  /** Artifacts namespace its binding uses. */
  artifactsNamespace: string;
}

const ConfigSchema = z.looseObject({
  vars: JsonObject,
  artifacts: z.array(z.object({
    binding: z.string(),
    namespace: z.string(),
  })),
});

/** Put the app in `dir`, configured for one deployment. */
export async function writeApp(
  dir: string,
  extensionFile: (path: string) => string,
  settings: AppSettings,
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
  await configureApp(dir, extensionFile, settings);
}

/** Write the app's `wrangler.json` again, from the one that ships. */
export async function configureApp(
  dir: string,
  extensionFile: (path: string) => string,
  { workerName, owner, vars, secrets, artifactsNamespace }: AppSettings,
): Promise<void> {
  const config = ConfigSchema.parse(
    JSON.parse(await Deno.readTextFile(extensionFile("app/wrangler.json"))),
  );
  const given = Object.entries(vars)
    .filter(([, value]) => value !== undefined);
  const settings = {
    ...config,
    name: workerName,
    artifacts: config.artifacts.map(({ binding }) => ({
      binding,
      namespace: artifactsNamespace,
    })),
    secrets: { required: secrets },
    vars: {
      ...config.vars,
      ...Object.fromEntries(given),
      [MARKER]: markerOf(owner),
    },
  };
  await Deno.writeTextFile(
    `${dir}/wrangler.json`,
    JSON.stringify(settings, null, 2),
  );
}
