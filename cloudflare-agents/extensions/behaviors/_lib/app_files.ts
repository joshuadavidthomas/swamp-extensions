// SPDX-License-Identifier: MIT
/** The app that ships with the extension, as files to deploy. @module */
import { z } from "npm:zod@4";
import { JsonObject, type JsonRecord, MADE_BY } from "./schemas.ts";

/** Plain variable of a Worker that says which behavior made it. */
export const MARKER = "SWAMP_DEPLOYMENT";
/** The variable's value for one behavior. */
export const markerOf = (owner: string): string => `${MADE_BY}:${owner}`;

/** npm's files, which ship together in `app/packages.json`. */
export const NPM_FILES = [
  "package.json",
  "package-lock.json",
  "container/package.json",
  "container/package-lock.json",
] as const;

/** Every other file the app is built from, relative to `app/`. */
export const APP_FILES = [
  "container/Dockerfile.txt",
  "container/claude.ts",
  "container/code.ts",
  "container/codex.ts",
  "container/daemon.ts",
  "container/tsconfig.json",
  "container/turn.ts",
  "src/agent.ts",
  "src/auth.ts",
  "src/code.ts",
  "src/container.ts",
  "src/container_workspace.ts",
  "src/egress.ts",
  "src/env.d.ts",
  "src/index.ts",
  "src/packs.ts",
  "src/pi.ts",
  "src/protocol.ts",
  "src/providers.ts",
  "src/remote.ts",
  "src/tokens.ts",
  "src/workspace.ts",
  "tsconfig.json",
  "wrangler.json",
] as const;

/** The agents that run in containers, by the Durable Object class of each. */
export const CONTAINER_CLASSES = {
  claude: "ClaudeAgent",
  codex: "CodexAgent",
} as const;
/** An agent that runs in a container. */
export type ContainerAgent = keyof typeof CONTAINER_CLASSES;
export const CONTAINER_AGENTS = Object.keys(
  CONTAINER_CLASSES,
) as ContainerAgent[];
/** Name of the image of every container in `wrangler.json`. */
const IMAGE = "agent";

/** What a deployment changes in the app's own configuration. */
export interface AppSettings {
  workerName: string;
  /** Id of the behavior that deploys it. */
  owner: string;
  /** Plain variables; undefined ones keep the app's default. */
  vars: Record<string, string | undefined>;
  /** Names of the secrets it gets: Wrangler passes on only those it expects. */
  secrets: string[];
  /** The agents that get a container; `true` is all of them. */
  containers: boolean | readonly ContainerAgent[];
  /**
   * Agents whose Durable Object class stays without a container, so that its
   * conversations are kept: Cloudflare refuses to drop a class silently.
   */
  classes?: readonly ContainerAgent[];
}

/** Name of an agent's container application. */
export const containerName = (
  workerName: string,
  agent: ContainerAgent,
): string => `${workerName}-${agent}`;

/** Names of the container applications that belong to a Worker. */
export const containerNames = (workerName: string): string[] =>
  CONTAINER_AGENTS.map((agent) => containerName(workerName, agent));

/**
 * Repositories in Cloudflare's registry that Wrangler can push the agents'
 * image to. It builds the image once and names it after the Worker, the first
 * class that uses it, and the image, as `buildDurableObjectImageTag` does.
 */
export const imageRepositories = (workerName: string): string[] =>
  CONTAINER_AGENTS.map((agent) =>
    `${workerName}-${CONTAINER_CLASSES[agent]}-${IMAGE}`.toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  );

const ConfigSchema = z.looseObject({
  vars: JsonObject,
  durable_objects: z.object({ bindings: z.array(JsonObject) }),
  exports: JsonObject,
});

/** What the app's configuration has more for the agents in containers. */
function withContainers(
  { durable_objects, exports }: z.output<typeof ConfigSchema>,
  workerName: string,
  on: readonly ContainerAgent[],
  kept: readonly ContainerAgent[],
): JsonRecord {
  const each = CONTAINER_AGENTS
    .filter((agent) => on.includes(agent) || kept.includes(agent))
    .map((agent) => ({
      className: CONTAINER_CLASSES[agent],
      name: on.includes(agent) ? containerName(workerName, agent) : undefined,
    }));
  const classes = each.map(({ className, name }) => [
    className,
    {
      type: "durable-object",
      storage: "sqlite",
      ...(name && { container: name }),
    },
  ]);
  const bindings = each.map(({ className }) => ({
    name: className,
    class_name: className,
  }));
  const containers = each.flatMap(({ className, name }) =>
    name
      ? [{
        name,
        class_name: className,
        scheduling_policy: "durable_object",
        images: {
          [IMAGE]: {
            dockerfile: "container/Dockerfile.txt",
            build_context: "container",
          },
        },
      }]
      : []
  );
  return {
    durable_objects: { bindings: [...durable_objects.bindings, ...bindings] },
    exports: { ...exports, ...Object.fromEntries(classes) },
    ...(containers.length && { containers }),
  };
}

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
  { workerName, owner, vars, secrets, containers, classes = [] }: AppSettings,
): Promise<void> {
  const config = ConfigSchema.parse(
    JSON.parse(await Deno.readTextFile(extensionFile("app/wrangler.json"))),
  );
  const on = containers === true
    ? CONTAINER_AGENTS
    : containers === false
    ? []
    : containers;
  const given = Object.entries(vars)
    .filter(([, value]) => value !== undefined);
  const settings = {
    ...config,
    ...((on.length || classes.length) &&
      withContainers(config, workerName, on, classes)),
    name: workerName,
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
