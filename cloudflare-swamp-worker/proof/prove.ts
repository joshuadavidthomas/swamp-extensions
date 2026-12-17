/**
 * Proves that a swamp worker in a container runs @swamp/git and
 * @swamp/agent-runner unchanged, that the agent's patch comes back as data, and
 * that the pool launches such workers and leaves none behind.
 *
 *   deno task prove        the image and the example workflow
 *   deno task prove:all    the same, then every failure and isolation check
 *
 * Add `--platform=linux/amd64` to use the architecture Cloudflare runs.
 *
 * Everything runs on this machine: a throwaway swamp repository and serve, a
 * private git server, a scripted model behind the real agent CLIs, and the real
 * Wrangler, which runs the app locally and deploys it to a fake Cloudflare.
 */

import { startGitServer } from "./git_server.ts";
import {
  check,
  cleanUp,
  cleanups,
  createRepository,
  createSource,
  docker,
  EDIT,
  exec,
  GIT_TOKEN,
  heading,
  HOST,
  IMAGE,
  interrupt,
  must,
  note,
  platform,
  ROOT,
  seconds,
  serverToken,
  startServe,
  state,
  work,
} from "./harness.ts";
import { proveDeploy } from "./deploy.ts";
import {
  proveCapabilities,
  proveFaults,
  proveIsolation,
  proveLifetime,
  provePatch,
  proveTimeLimit,
} from "./image.ts";
import { startModelServer } from "./model_server.ts";
import { provePool, provePoolFailures } from "./pool.ts";

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  Deno.addSignalListener(signal, interrupt);
}

/** The parts in order; `prove` runs the first two and `prove:all` every one. */
const PARTS = {
  patch: provePatch,
  pool: provePool,
  "pool-failures": provePoolFailures,
  deploy: proveDeploy,
  lifetime: proveLifetime,
  faults: proveFaults,
  isolation: proveIsolation,
  capabilities: proveCapabilities,
  "time-limit": proveTimeLimit,
};
/** `--only=<part>,<part>` is for work on one part. */
const only = Deno.args.find((arg) => arg.startsWith("--only="))?.slice(7)
  .split(",");
const names = only ??
  Object.keys(PARTS).slice(0, Deno.args.includes("--all") ? undefined : 2);
for (const name of names) {
  if (!(name in PARTS)) throw new Error(`There is no part "${name}".`);
}

const began = performance.now();
try {
  heading("Image");
  const build = await exec("docker", [
    "build",
    ...platform,
    "--tag",
    IMAGE,
    `${ROOT}image`,
  ]);
  if (build.code !== 0) throw new Error(build.stderr);
  const [image] = JSON.parse(await docker("image", "inspect", IMAGE));
  const variable = (name: string): string =>
    image.Config.Env.find((entry: string) => entry.startsWith(`${name}=`))
      .split("=")[1];
  state.codexVersion = variable("CODEX_VERSION");
  state.claudeVersion = variable("CLAUDE_VERSION");
  const inImage = image.Config
    .Labels["org.opencontainers.image.version"] as string;
  const { version } = JSON.parse(
    await must("swamp", ["version", "--json"]),
  );
  check(
    inImage === version,
    `the image has this machine's swamp, ${version}`,
    `the image has ${inImage}: update SWAMP_IMAGE in image/Dockerfile`,
  );
  note(
    `Codex ${state.codexVersion}, Claude Code ${state.claudeVersion}, ` +
      image.Architecture,
  );

  await Deno.mkdir(`${work}/git`);
  const source = await createSource();
  await must("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-keyout",
    `${work}/key.pem`,
    "-out",
    `${work}/cert.pem`,
    "-subj",
    `/CN=${HOST}`,
    "-addext",
    `subjectAltName=DNS:${HOST},DNS:localhost`,
  ]);
  state.git = startGitServer({
    root: `${work}/git`,
    token: GIT_TOKEN,
    cert: await Deno.readTextFile(`${work}/cert.pem`),
    key: await Deno.readTextFile(`${work}/key.pem`),
  });
  cleanups.push(() => state.git.stop());
  state.model = startModelServer(EDIT);
  cleanups.push(() => state.model.stop());

  await createRepository();
  await Deno.writeTextFile(
    `${work}/admin-token`,
    await serverToken("proof-admin", "user:proof-admin"),
    { mode: 0o600 },
  );
  state.workerServerToken = await serverToken("proof-worker", "worker:proof");
  state.serve = await startServe();

  for (const [name, prove] of Object.entries(PARTS)) {
    if (names.includes(name)) await prove(source);
  }
} catch (error) {
  state.failures++;
  console.error(error);
  for (const log of ["serve.log", "app.log"]) {
    const text = await Deno.readTextFile(`${work}/${log}`).catch(() => "");
    console.error(`\n${log}:\n${text.split("\n").slice(-30).join("\n")}`);
  }
} finally {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    Deno.removeSignalListener(signal, interrupt);
    Deno.addSignalListener(signal, () => console.log("Cleaning up."));
  }
  state.interrupted = false;
  await cleanUp();
}

console.log(
  state.failures === 0
    ? `\nProved in ${seconds(began)}.`
    : `\n${state.failures} check(s) failed after ${seconds(began)}.`,
);
Deno.exit(state.failures === 0 ? 0 : 1);
