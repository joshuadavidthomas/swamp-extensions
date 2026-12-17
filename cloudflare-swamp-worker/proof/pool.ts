/**
 * Proves the pool: the real app and its containers run in `wrangler dev`, and
 * the real swamp launches and stops them.
 */

import {
  APP_PORT,
  check,
  cleanups,
  describe,
  docker,
  EDIT,
  EXAMPLE,
  exec,
  exitCode,
  GIT_TOKEN,
  heading,
  HOST,
  IMAGE,
  IMPOSTOR_PORT,
  LOGIN_SECRET,
  MODEL_KEY,
  must,
  note,
  POOL_TOKEN,
  probeCommand,
  readPatch,
  readProbe,
  remote,
  repo,
  ROOT,
  type Run,
  runMethod,
  runWorkflow,
  seconds,
  secretsOnDisk,
  SERVE_VARIABLE,
  startServe,
  state,
  step,
  swampJson,
  until,
  work,
} from "./harness.ts";

const APP = `swamp-proof-${crypto.randomUUID().slice(0, 8)}`;
const MAX_WORKERS = 3;
/** Wrangler always builds for the architecture Cloudflare runs. */
const AMD_IMAGE = `${IMAGE}-amd64`;

// The app

interface DevOptions {
  /** What the app says its image has. */
  swampVersion?: string;
  dockerfile?: string;
}

let dev: Deno.ChildProcess | undefined;

async function stopApp() {
  if (!dev) return;
  // Wrangler leaves workerd behind unless the whole group is told to end.
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      Deno.kill(-dev.pid, signal);
    } catch { /* already gone */ }
    if (signal === "SIGTERM") {
      await Promise.race([
        dev.status,
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
  }
  dev = undefined;
  const left = await docker(
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `name=${APP}`,
  );
  const ids = left.split("\n").filter(Boolean);
  // Wrangler may still be removing them too.
  if (ids.length > 0) await exec("docker", ["rm", "--force", ...ids]);
}

/**
 * Runs the app as it is, with an image that also trusts the proof's git server
 * and sends Claude Code to the scripted model.
 */
async function startApp(
  { swampVersion, dockerfile }: DevOptions = {},
): Promise<void> {
  await stopApp();
  const app = `${work}/app`;
  const image = `${work}/pool-image`;
  await Deno.mkdir(image, { recursive: true });
  await Deno.copyFile(`${work}/cert.pem`, `${image}/ca.pem`);
  await Deno.writeTextFile(
    `${image}/settings.json`,
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: `http://${HOST}:${state.model.port}` },
    }),
  );
  await Deno.writeTextFile(
    `${image}/Dockerfile`,
    dockerfile ?? `FROM ${AMD_IMAGE}
COPY --chmod=644 ca.pem /etc/proof-ca.pem
COPY --chown=agent settings.json /home/agent/.claude/settings.json
ENV GIT_SSL_CAINFO=/etc/proof-ca.pem
`,
  );
  await Deno.mkdir(app, { recursive: true });
  await must("cp", ["-R", `${ROOT}app/src`, app]);
  await must("ln", ["-sfn", `${ROOT}app/node_modules`, `${app}/node_modules`]);
  const config = JSON.parse(
    await Deno.readTextFile(`${ROOT}app/wrangler.json`),
  );
  config.name = APP;
  config.vars.MAX_WORKERS = String(MAX_WORKERS);
  config.vars.SWAMP_VERSION = swampVersion ?? config.vars.SWAMP_VERSION;
  config.containers[0].images.worker = { dockerfile: `${image}/Dockerfile` };
  await Deno.writeTextFile(`${app}/wrangler.json`, JSON.stringify(config));
  await Deno.writeTextFile(`${work}/app.env`, `POOL_TOKEN=${POOL_TOKEN}\n`, {
    mode: 0o600,
  });
  dev = new Deno.Command("/bin/sh", {
    args: [
      "-c",
      'exec node node_modules/wrangler/bin/wrangler.js "$@" >> "$LOG" 2>&1',
      "wrangler",
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(APP_PORT),
      "--env-file",
      `${work}/app.env`,
      "--persist-to",
      `${work}/app-state`,
    ],
    cwd: app,
    clearEnv: true,
    env: {
      HOME: Deno.env.get("HOME") ?? "",
      PATH: Deno.env.get("PATH") ?? "",
      LOG: `${work}/app.log`,
      CI: "true",
      WRANGLER_LOG_PATH: `${work}/wrangler-logs`,
      WRANGLER_SEND_METRICS: "false",
    },
    stdin: "null",
    stdout: "null",
    stderr: "null",
    detached: true,
  }).spawn();
  let ended = false;
  dev.status.then(() => ended = true);
  await until("wrangler dev", async () => {
    if (ended) throw new Error("wrangler dev ended");
    try {
      const response = await fetch(`http://127.0.0.1:${APP_PORT}/v1/info`, {
        headers: { Authorization: `Bearer ${POOL_TOKEN}` },
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }, 180_000);
}

cleanups.push(stopApp);

/** The app's containers, newest first. */
async function containers(onlyRunning = false): Promise<string[]> {
  const names = await docker(
    "ps",
    "--filter",
    `name=${APP}`,
    "--format",
    "{{.Names}}",
    ...onlyRunning ? [] : ["--all"],
  );
  return names.split("\n")
    .filter((name) => name && !name.endsWith("-proxy"));
}

const noneRuns = async () => (await containers(true)).length === 0;

/** Waits for a container that was not there before. */
async function newContainer(known: string[]): Promise<string> {
  let found: string | undefined;
  await until("a container", async () => {
    found = (await containers()).find((name) => !known.includes(name));
    return found !== undefined;
  }, 120_000);
  return found!;
}

async function tokensIn(container: string): Promise<Record<string, string>> {
  const env: string[] = JSON.parse(
    await docker("inspect", "--format", "{{json .Config.Env}}", container),
  );
  const value = (name: string) =>
    env.find((entry) => entry.startsWith(`${name}=`))!.slice(name.length + 1);
  return {
    "worker token": value("SWAMP_WORKER_TOKEN"),
    "server token": value("SWAMP_SERVER_TOKEN"),
  };
}

// Where a secret could have been written down

async function* files(directory: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(directory)) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory) yield* files(path);
    else if (entry.isFile) yield path;
  }
}

/** Names the secrets that are in a file, or in any data that Swamp stored. */
async function secretsWritten(
  secrets: Record<string, string>,
): Promise<string[]> {
  const found = new Set<string>();
  const search = (place: string, text: string) => {
    for (const [name, secret] of Object.entries(secrets)) {
      // Without the token's name, which is no secret.
      const key = secret.split(".").at(-1)!;
      if (text.includes(key)) found.add(`${name}: ${place}`);
    }
  };
  const decoder = new TextDecoder("latin1");
  for (const place of [repo, `${work}/app-state`]) {
    for await (const path of files(place)) {
      search(path, decoder.decode(await Deno.readFile(path)));
    }
  }
  for (const log of ["serve.log", "app.log"]) {
    search(log, await Deno.readTextFile(`${work}/${log}`));
  }
  const everything = await must("swamp", [
    "data",
    "query",
    "version >= 0",
    "--select",
    "content",
    ...remote(),
    "--json",
  ], { cwd: repo });
  search("swamp's data", everything);
  if (!everything.includes("launchId")) {
    throw new Error("the query missed data");
  }
  return [...found];
}

// The proof

/** The example workflow with one provider, and a search for every secret. */
async function proveExample(provider: "codex" | "claude") {
  const known = await containers();
  const started = performance.now();
  const pending = runWorkflow(EDIT, { provider }, EXAMPLE);
  const container = await newContainer(known);
  const tokens = await tokensIn(container);
  state.model.command = `${EDIT}; id -un; ${await probeCommand({
    ...tokens,
    "pool token": POOL_TOKEN,
  })}`;
  const run = await pending;
  check(
    run.status === "succeeded",
    `${provider}: launch, agent, and cleanup succeed in ${seconds(started)}`,
    run.steps,
  );
  for (const { name, status, duration } of run.steps) {
    note(`${name}: ${status} in ${duration}ms`);
  }
  const patch = await readPatch(run);
  check(
    patch?.files.join() === "README.md,docs/NEW.md",
    "the patch is data on serve",
    patch,
  );
  const output = state.model.outputs.at(-1) ?? "";
  check(
    /^agent$/m.test(output) &&
      state.model.authorizations.at(-1)?.endsWith(MODEL_KEY) === true,
    "the agent ran as its own user, with the model key from the vault",
    output,
  );
  const probe = readProbe();
  check(
    probe !== undefined && describe(probe.found).length === 0 &&
      ["init", "worker", "runner", "agent"].every((name) =>
        probe.readable[name]?.environment === false &&
        probe.readable[name]?.memory === false
      ),
    "it finds no token or key, and can inspect no other process",
    probe ?? output,
  );
  check(
    await noneRuns() && await exitCode(container) === 0,
    "the container is gone when the workflow ends, with exit code 0",
  );
  const secrets = {
    ...tokens,
    "git token": GIT_TOKEN,
    "model key": MODEL_KEY,
    "pool token": POOL_TOKEN,
    "serve variable": SERVE_VARIABLE,
  };
  check(
    (await secretsOnDisk(container, secrets)).length === 0,
    "no secret is on the container's disk",
  );
  const written = await secretsWritten(secrets);
  check(
    written.length === 0,
    "no secret is in swamp's data, the app's storage, or a log",
    written,
  );
}

async function proveRepeats() {
  const known = await containers();
  const inputs = { name: "repeated", maxDispatches: 3 };
  const first = await runMethod("pool", "launch", inputs);
  const second = await runMethod("pool", "launch", inputs);
  check(
    first.data?.status === "running" &&
      first.data.launchId === second.data?.launchId &&
      (await containers()).length === known.length + 1,
    "launching twice with one name starts one container",
    first.error ?? second.error,
  );
  const other = await runMethod("pool", "launch", {
    ...inputs,
    maxDispatches: 4,
  });
  check(
    other.error?.includes("other settings") ?? false,
    "the same name with other settings is refused",
    other.error,
  );
  const { data: status } = await runMethod("pool", "status");
  check(
    status?.activeWorkers === 1 && status.launches[0].spec.name === "repeated",
    "status shows the running launch",
    JSON.stringify(status),
  );
  const stopped = await runMethod("pool", "stop", { name: "repeated" });
  const again = await runMethod("pool", "stop", { name: "repeated" });
  const never = await runMethod("pool", "stop", { name: "never-launched" });
  check(
    stopped.data?.status === "stopped" && again.data?.status === "stopped" &&
      !never.error && await noneRuns(),
    "stop can be repeated, and stopping an unknown name is fine",
    stopped.error ?? again.error ?? never.error,
  );
  const keys = await tokenKeys();
  check(keys.length === 0, "and no token secret is left in the vault", keys);
  const anew = await runMethod("pool", "launch", inputs);
  check(
    anew.data?.status === "running" &&
      anew.data.launchId !== first.data?.launchId,
    "a stopped name can be launched again",
    anew.error,
  );
  const all = await runMethod("pool", "stop", { all: true });
  check(
    all.data?.status === "stopped" && await noneRuns(),
    "stop all ends it",
    all.error,
  );
}

/** Vault keys of tokens; there are none unless a launch is running. */
async function tokenKeys(): Promise<string[]> {
  const { secretKeys } = await swampJson([
    "vault",
    "list-keys",
    "default",
    ...remote(),
  ]);
  if (!secretKeys.includes("POOL_TOKEN")) throw new Error("wrong vault");
  return secretKeys.filter((key: string) =>
    /^(worker|server)-token-/.test(key)
  );
}

/** Kills serve, as `kill -9` does, as soon as a launch has its container. */
async function killDuringLaunch(name: string) {
  const known = await containers();
  const pending = runMethod("pool", "launch", { name, maxDispatches: 3 });
  await newContainer(known);
  await state.serve.kill();
  await pending;
  state.serve = await startServe();
}

async function proveKill() {
  await killDuringLaunch("killed");
  const started = performance.now();
  const again = await runMethod("pool", "launch", {
    name: "killed",
    maxDispatches: 3,
  });
  check(
    again.data?.status === "running" && (await containers(true)).length === 1,
    `serve killed (-9) during a launch: launching again gives one working container, after ${
      seconds(started)
    }`,
    JSON.stringify(again),
  );
  await runMethod("pool", "stop", { name: "killed" });

  await killDuringLaunch("orphaned");
  const { error } = await runMethod("pool", "stop", { name: "orphaned" });
  const keys = await tokenKeys();
  check(
    !error && await noneRuns() && keys.length === 0,
    "killed again, and stopped by name: no container and no token secret is left",
    error ?? keys,
  );
}

export async function provePool() {
  heading("The pool, with the app in wrangler dev");
  await docker(
    "build",
    "--platform",
    "linux/amd64",
    "--tag",
    AMD_IMAGE,
    `${ROOT}image`,
  );
  const started = performance.now();
  await startApp();
  note(`wrangler dev is ready after ${seconds(started)}`);
  await proveExample("codex");
  await proveExample("claude");
  await proveRepeats();
  await proveKill();
}

// Failures

/** What can be at an address instead of this swamp serve. */
function startImpostor() {
  const headers: (string | null)[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: IMPOSTOR_PORT, onListen: () => {} },
    (request) => {
      const { pathname } = new URL(request.url);
      const [, kind, ...path] = pathname.split("/");
      const secret = request.headers.get("CF-Access-Client-Secret");
      if (kind === "website") return new Response("Hello");
      if (kind === "login" && secret !== LOGIN_SECRET) {
        return Response.redirect("https://login.example.com/", 302);
      }
      if (path.join("/") === "health") {
        return Response.json({ status: "ok", version: "1" });
      }
      if (path.join("/") === "api/v1/health" && kind === "open") {
        return Response.json({ status: "ok" });
      }
      if (request.headers.get("Upgrade")) headers.push(secret);
      return new Response("Unauthorized: token required", { status: 401 });
    },
  );
  cleanups.push(() => server.shutdown());
  return { headers };
}

async function proveWrongServes() {
  heading("A worker that cannot connect");
  const impostor = startImpostor();
  for (
    const [pool, problem, words] of [
      ["pool-unreachable", "a wrong address", "could not reach"],
      ["pool-website", "something that is not serve", "not swamp serve"],
      ["pool-open", "a serve without authentication", "--auth-mode token"],
      ["pool-login", "a login in front of serve", "Set serveHeaders"],
      ["pool-headers", "another serve, behind a login", "refused the worker's"],
    ]
  ) {
    const started = performance.now();
    const { error = "" } = await runMethod(pool, "launch", {
      name: "wrong",
      maxDispatches: 1,
    });
    check(
      error.includes(words) && await noneRuns(),
      `${problem}: launch fails after ${seconds(started)}, and nothing runs`,
      error,
    );
    note(error);
  }
  check(
    impostor.headers.length > 0 &&
      impostor.headers.every((secret) => secret === LOGIN_SECRET),
    "with serveHeaders the worker gets past the login",
    JSON.stringify(impostor.headers.length),
  );
  const written = await secretsWritten({ "login secret": LOGIN_SECRET });
  check(written.length === 0, "and their secret is written nowhere", written);
}

async function proveLimits() {
  heading("Limits");
  const started = performance.now();
  const short = await runMethod("pool", "launch", {
    name: "short",
    maxDispatches: 3,
    idleTimeoutMs: 60_000,
    lifetimeMs: 60_000,
  });
  if (short.error) throw new Error(short.error);
  const { error = "" } = await runMethod("pool", "launch", {
    name: "too-many",
    workers: MAX_WORKERS,
    maxDispatches: 1,
  });
  check(
    error.includes(`2 of ${MAX_WORKERS} are free`) &&
      (await containers(true)).length === 1,
    "a launch beyond the limit starts nothing",
    error,
  );
  const two = await runMethod("pool", "launch", {
    name: "two",
    workers: 2,
    maxDispatches: 1,
  });
  check(
    two.data?.workers.length === 2 && (await containers(true)).length === 3,
    "one launch can start several workers",
    two.error,
  );
  await runMethod("pool", "stop", { name: "two" });

  await until("the end of the lifetime", noneRuns, 90_000);
  const { data } = await runMethod("pool", "stop", { name: "short" });
  check(
    data?.workers[0].reason === "expired",
    `an unused worker is destroyed at its deadline, after ${seconds(started)}`,
    JSON.stringify(data),
  );
}

async function cancel(run: Promise<Run>): Promise<Run> {
  const { results } = await swampJson([
    "workflow",
    "history",
    "search",
    ...remote(),
  ]);
  const active = results.find(({ status }: Run) => status === "running");
  await must("swamp", [
    "workflow",
    "cancel",
    "--run",
    active.runId,
    ...remote(),
  ], { cwd: repo });
  return await run;
}

async function proveWorkflowFaults() {
  heading("Workflows that do not finish");
  const refused = await runWorkflow("", {}, EXAMPLE);
  check(
    step(refused, "agent-succeeded").status === "failed" &&
      step(refused, "stop").status === "succeeded" && await noneRuns(),
    "the agent fails: the cleanup job still stops the worker",
    refused.steps,
  );

  let known = await containers();
  const early = runWorkflow(EDIT, {}, EXAMPLE);
  await newContainer(known);
  const canceled = await cancel(early);
  const at = performance.now();
  await until("the container to end", noneRuns, 30_000);
  check(
    canceled.status !== "succeeded",
    `canceled during launch: the container is gone ${seconds(at)} later`,
    canceled.steps,
  );

  known = await containers();
  const late = runWorkflow(
    `sleep 25; ${EDIT}`,
    { idleTimeoutMs: "10000" },
    EXAMPLE,
  );
  const container = await newContainer(known);
  await until("the agent", async () => {
    const { stdout } = await exec("docker", ["top", container]);
    return stdout.includes("sleep 25");
  });
  await cancel(late);
  const since = performance.now();
  await until("the idle timeout", noneRuns, 60_000);
  check(
    await exitCode(container) === 0,
    `canceled during the agent step: the idle timeout ends the container ${
      seconds(since)
    } later`,
  );
}

async function proveWrongSetup() {
  heading("A wrong setup is refused before anything starts");
  const known = await containers();
  await state.serve.stop();
  state.serve = await startServe({ shipEnvironment: true });
  const inputs = { name: "refused", maxDispatches: 1 };
  const open = await runMethod("pool", "launch", inputs);
  check(
    open.error?.includes("dispatch-env-allow: []") ?? false,
    "serve would send its environment to workers",
    open.error,
  );
  await state.serve.stop();
  state.serve = await startServe();

  await startApp({ swampVersion: "20200101.000000.0" });
  const old = await runMethod("pool", "launch", inputs);
  check(
    (old.error?.includes("They must be the same: run deploy") ?? false) &&
      (await containers()).length <= known.length,
    "the image has another swamp version than serve",
    old.error,
  );

  heading("An image that does not start");
  await startApp({
    dockerfile: `FROM ${AMD_IMAGE}\nENTRYPOINT ["/missing"]\n`,
  });
  const started = performance.now();
  const broken = await runMethod("pool", "launch", {
    ...inputs,
    waitTimeoutMs: 60_000,
  });
  check(
    broken.error !== undefined && await noneRuns(),
    `launch fails after ${seconds(started)}, and nothing runs`,
    JSON.stringify(broken),
  );
  note(broken.error ?? "");
  await stopApp();
}

export async function provePoolFailures() {
  if (!dev) await startApp();
  await proveWrongServes();
  await proveLimits();
  await proveWorkflowFaults();
  await proveWrongSetup();
}
