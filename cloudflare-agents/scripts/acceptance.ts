// SPDX-License-Identifier: MIT
/**
 * Proves the extension against the real app, the real model, and the real
 * `swamp` command, with processes killed at the worst moments.
 *
 *   deno task acceptance          # every step
 *   deno task acceptance kill     # only the steps named
 *
 * It needs `npm ci` in `app/`, a signed-in `swamp`, and Git; the Pi steps need
 * a Wrangler login with Workers AI, and the container and deploy steps need
 * Docker. The app runs in `wrangler dev` and the code comes from a Git server on
 * this machine: nothing is deployed to Cloudflare.
 *
 * The steps, in groups that are cheap to repeat on their own:
 *
 *   auth run kill unsent restart alarm     # Pi on Workers AI
 *   code codekill coderetry                # Pi on Workers AI, with code
 *   agents cage boxcode boxkill boxlost boxretry boxreview boxabort boxlarge
 *                                          # Claude Code and Codex in Docker
 *   deploy                                 # Wrangler, against a fake account
 *
 * Only the Pi steps reach a real model, billed as Workers AI usage: a full run
 * sends nine small prompts, five in the first group (`auth` sends none) and
 * four in the second (`coderetry` sends two). A prompt on code takes a few
 * model turns, and `restart`, `alarm`, and `codekill` kill the app while the
 * model answers, so the model is asked for that turn again. The container steps
 * use a scripted model on this machine, and `deploy` holds its one prompt
 * before it gets to the app: they cost nothing.
 *
 * @module
 */
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";
import { containerSteps, removeContainers } from "./acceptance_containers.ts";
import { deploySteps } from "./acceptance_deploy.ts";
import { piSteps } from "./acceptance_pi.ts";
import {
  ANTHROPIC_KEY,
  app,
  check,
  DevServer,
  GIT_TOKEN,
  OPENAI_KEY,
  Proxy,
  Repo,
  type Steps,
  TOKEN,
} from "./acceptance_support.ts";
import { API_TOKEN } from "./cloudflare_api.ts";
import { GitServer } from "./git_server.ts";
import { ModelServer } from "./model_server.ts";

const steps: Steps = { ...piSteps, ...containerSteps, ...deploySteps };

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
  const withContainers = Object.keys(containerSteps)
    .some((name) => !names.length || names.includes(name));
  const model = withContainers ? new ModelServer() : undefined;
  const dev = new DevServer(dir, { model });
  const repo = new Repo(`${dir}/repo`);
  const proxy = new Proxy();
  const git = await new GitServer(GIT_TOKEN).listen();
  let failed = false;
  try {
    await dev.prepare();
    await Promise.all([dev.start(), repo.create()]);
    const { body } = await app("/v3/info");
    check(body.protocol === PROTOCOL_VERSION, "the app is up", body);
    for (const [name, [title, step]] of Object.entries(steps)) {
      if (names.length && !names.includes(name)) continue;
      console.log(`\n${name}: ${title}`);
      const started = Date.now();
      await step({ dir, git, dev, proxy, repo, model });
      console.log(`  (${((Date.now() - started) / 1_000).toFixed(1)} s)`);
    }
    console.log("\nclean: The tokens stay out of data and logs");
    const own = await leaks(dir, TOKEN, ANTHROPIC_KEY, OPENAI_KEY);
    check(
      own === `${dir}/env`,
      "only the app's settings have its token and the model's keys",
      own,
    );
    // Swamp's data, the checkouts, the log, and the app's storage.
    const found = await leaks(
      dir,
      API_TOKEN,
      GIT_TOKEN,
      btoa(GIT_TOKEN).replace(/=+$/, ""),
      btoa(`x-access-token:${GIT_TOKEN}`).replace(/=+$/, ""),
    );
    check(
      found === "",
      "no file at all has the Git server's, or Cloudflare's",
      found,
    );
    console.log("\nPASSED");
  } catch (error) {
    failed = true;
    console.error(`\nFAILED ${error instanceof Error ? error.message : error}`);
  } finally {
    await dev.kill();
    if (model) await removeContainers();
    await model?.[Symbol.asyncDispose]();
    await proxy.close();
    await git.close();
    await repo.forget();
    if (failed) console.error(`Kept ${dir}`);
    else await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(failed ? 1 : 0);
}

await main(Deno.args);
