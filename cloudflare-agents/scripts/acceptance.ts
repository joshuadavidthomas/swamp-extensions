// SPDX-License-Identifier: MIT
/**
 * Proves the extension against the real app, a scripted model, and the real
 * `swamp` command, with processes killed at the worst moments.
 *
 *   deno task acceptance          # every step
 *   deno task acceptance kill     # only the steps named
 *
 * It needs `npm ci` in `app/`, a signed-in `swamp`, Git, and Docker for the
 * container backend; the Pi steps use their scripted Workers AI stand-in, so
 * they spend no model tokens. The app runs in `cf dev` beside a test-only
 * Worker, both on Cloudflare's local Artifacts simulator: nothing is deployed
 * to Cloudflare.
 *
 * The steps, in groups that are cheap to repeat on their own:
 *
 *   auth run kill unsent restart alarm     # Pi on a scripted model
 *   code codekill followup                 # Pi on code
 *   ladder container readonly              # Pi's backends and read-only mode
 *   deploy                                 # cf, against a fake account
 *
 * `kill`, `restart`, and `codekill` kill the app while the model answers, so
 * the turn is replayed or asked again. `deploy` holds its one prompt before it
 * gets to the app: it costs nothing.
 *
 * @module
 */
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";
import { deploySteps } from "./acceptance_deploy.ts";
import { piSteps } from "./acceptance_pi.ts";
import {
  app,
  ArtifactsHelper,
  check,
  DevServer,
  Proxy,
  Repo,
  type Steps,
  TOKEN,
} from "./acceptance_support.ts";
import { API_TOKEN } from "./cloudflare_api.ts";

const steps: Steps = { ...piSteps, ...deploySteps };

/** Files under a folder that contain one of these texts. */
async function leaks(dir: string, ...secrets: string[]): Promise<string> {
  const { stdout } = await new Deno.Command("grep", {
    args: ["-rlF", ...secrets.flatMap((secret) => ["-e", secret]), dir],
  }).output();
  return new TextDecoder().decode(stdout).trim();
}

async function main(names: string[]): Promise<void> {
  const unknown = names.filter((name) => !(name in steps));
  if (unknown.length) {
    throw new Error(`Unknown: ${unknown}. Steps: ${Object.keys(steps)}.`);
  }
  const dir = await Deno.makeTempDir({ prefix: "cloudflare-agents-" });
  await Deno.mkdir(`${dir}/repo`);
  const dev = new DevServer(dir);
  const repo = new Repo(`${dir}/repo`);
  const proxy = new Proxy();
  const artifacts = new ArtifactsHelper();
  let failed = false;
  try {
    await dev.prepare();
    await Promise.all([dev.start(), repo.create()]);
    const { body } = await app("/v3/info");
    check(body.protocol === PROTOCOL_VERSION, "the app is up", body);
    const created = await artifacts.create("namespace-probe");
    const probe = await app(
      `/v3/probe-repo?name=${encodeURIComponent(created.name)}`,
    );
    check(
      probe.status === 200 && probe.body.name === created.name &&
        probe.body.remote === created.remote,
      "the app's Artifacts binding sees the repo the helper created",
      probe.body,
    );
    for (const [name, [title, step]] of Object.entries(steps)) {
      if (names.length && !names.includes(name)) continue;
      console.log(`\n${name}: ${title}`);
      const started = Date.now();
      await step({ dir, artifacts, dev, proxy, repo });
      console.log(`  (${((Date.now() - started) / 1_000).toFixed(1)} s)`);
    }
    console.log("\nclean: The tokens stay out of data and logs");
    const own = await leaks(dir, TOKEN);
    check(
      own === "",
      "no file has the app's token",
      own,
    );
    // Swamp's data, the checkouts, the log, and the app's storage.
    const found = await leaks(dir, API_TOKEN);
    check(
      found === "",
      "no file at all has Cloudflare's token",
      found,
    );
    console.log("\nPASSED");
  } catch (error) {
    failed = true;
    console.error(`\nFAILED ${error instanceof Error ? error.message : error}`);
  } finally {
    try {
      await dev.kill();
    } finally {
      await dev.clean();
    }
    await proxy.close();
    await repo.forget();
    if (failed) console.error(`Kept ${dir}`);
    else await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(failed ? 1 : 0);
}

await main(Deno.args);
