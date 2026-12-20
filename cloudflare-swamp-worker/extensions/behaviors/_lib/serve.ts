// SPDX-License-Identifier: MIT
/**
 * Checks of the serve that a launch runs in. Its token authentication is
 * checked by the container, which sees serve as everyone else does.
 *
 * @module
 */
import { parse } from "jsr:@std/yaml@1.3.0";
import { z } from "npm:zod@4";
import type { Host } from "./context.ts";
import { ServeConfigError } from "./errors.ts";

const ConfigSchema = z.object({
  "dispatch-env-allow": z.union([
    z.string().transform((names) => names.split(",")),
    z.array(z.string()),
  ]).nullish(),
});

/** The value of a command line option, in either spelling. */
function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** Names of the variables serve sends with each step; undefined means all. */
async function dispatchAllowList(
  host: Host,
  repoDir: string,
): Promise<string[] | undefined> {
  const given = option(host.args, "--dispatch-env-allow") ??
    host.env("SWAMP_DISPATCH_ENV_ALLOW");
  if (given !== undefined) return given.split(",");
  const path = option(host.args, "--config") ?? ".swamp/serve.yaml";
  let text: string;
  try {
    text = await Deno.readTextFile(
      path.startsWith("/") ? path : `${repoDir}/${path}`,
    );
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  return ConfigSchema.safeParse(parse(text)).data?.["dispatch-env-allow"] ??
    undefined;
}

/**
 * Refuse to launch workers for a serve that would send them its environment.
 * Returns serve's version, which the worker must have too.
 */
export async function checkServe(host: Host, repoDir: string): Promise<string> {
  const version = host.env("SWAMP_BUILD_VERSION");
  if (host.args[0] !== "serve" || !version) {
    throw new ServeConfigError(
      "launch has to run inside swamp serve, which the workers connect to: run it as a workflow step without placement, or with --server.",
    );
  }
  const allowed = (await dispatchAllowList(host, repoDir))
    ?.map((name) => name.trim()).filter(Boolean);
  if (!allowed || allowed.length > 0) {
    throw new ServeConfigError(
      `swamp serve would send ${
        allowed ? allowed.join(", ") : "its whole environment"
      } to the worker with every step, where an agent could read it. Put "dispatch-env-allow: []" in .swamp/serve.yaml, or start serve with an empty SWAMP_DISPATCH_ENV_ALLOW.`,
    );
  }
  return version;
}
