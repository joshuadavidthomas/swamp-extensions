// SPDX-License-Identifier: MIT
/**
 * The first program in the container: the SDK's daemon, which runs the agent
 * for each prompt that the Durable Object sends.
 *
 * @module
 */
import { cliAdapter, serveFromEnv } from "agents/harness/container/runtime";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { adapt } from "./turn.ts";

/** The user that the agents run as; the image makes it. */
const USER = { uid: 10_001, gid: 10_001 };

const env = { ...process.env };
const program = [claude, codex].find(({ id }) => id === env.CF_HARNESS_ADAPTER);

// The image's build starts this once without one, to see that it loads.
if (program) {
  // The agent gets what is left, and the daemon's own token is not for it.
  for (const name of Object.keys(env)) {
    if (name.startsWith("CF_HARNESS_")) delete process.env[name];
  }
  await serveFromEnv(
    cliAdapter({
      ...adapt(program),
      user: USER,
      // In a folder of root's, so no agent can put a link where a home was.
      homes: "/var/lib/agent-homes",
    }),
    env,
  );
}
