/**
 * Proves that a swamp worker in a container runs @swamp/git and
 * @swamp/agent-runner unchanged, and that the agent's patch comes back as data.
 *
 *   deno task prove        the proof
 *   deno task prove:all    the proof, then the failure and isolation checks
 *
 * Add `--platform=linux/amd64` to use the architecture Cloudflare runs.
 *
 * Everything runs on this machine: a throwaway swamp repository and serve, a
 * private git server, and a scripted model behind the real Codex CLI.
 */

import { startGitServer } from "./git_server.ts";
import { startModelServer } from "./model_server.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const IMAGE = "cloudflare-swamp-worker:proof";
const GIT_EXTENSION = "@swamp/git@2026.12.15.1";
const RUNNER_EXTENSION = "@swamp/agent-runner@2026.12.11.1";
/** How a container reaches this machine. */
const HOST = "host.docker.internal";

// Stand-ins for real secrets, made up for each run.
const GIT_TOKEN = `canary-git-${crypto.randomUUID()}`;
const MODEL_KEY = `canary-model-${crypto.randomUUID()}`;
const SERVE_VARIABLE = `canary-serve-${crypto.randomUUID()}`;

const EDIT = "printf 'Edited by the agent.\\n' >> README.md; " +
  "mkdir -p docs; printf 'A new file.\\n' > docs/NEW.md";

const platform = Deno.args.filter((arg) => arg.startsWith("--platform="));

const work = await Deno.makeTempDir({ prefix: "swamp-worker-proof-" });
const repo = `${work}/repo`;
const containerLabel = `swamp-worker-proof=${crypto.randomUUID()}`;
const cleanups: (() => Promise<unknown>)[] = [];
let failures = 0;

// Output

function heading(text: string) {
  console.log(`\n${text}`);
}

type Detail = string | string[] | Step[] | Patch | Probe | Probe["readable"];

function check(passed: boolean, text: string, detail: Detail = "") {
  if (!passed) failures++;
  console.log(`  ${passed ? "ok  " : "FAIL"} ${text}`);
  if (!passed) console.log(`       ${JSON.stringify(detail).slice(0, 2000)}`);
}

function note(text: string) {
  console.log(`       ${text}`);
}

function seconds(since: number): string {
  return `${((performance.now() - since) / 1000).toFixed(1)}s`;
}

// Commands

const children = new Set<Deno.ChildProcess>();
let interrupted = false;

/** Ends the proof at its next step; the cleanup at the end still runs. */
function interrupt() {
  interrupted = true;
  for (const child of children) child.kill("SIGTERM");
}

interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

async function exec(
  command: string,
  args: string[],
  options: { cwd?: string; stdin?: string } = {},
): Promise<Output> {
  if (interrupted) throw new Error("interrupted");
  const child = new Deno.Command(command, {
    args,
    cwd: options.cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  children.add(child);
  const writer = child.stdin.getWriter();
  if (options.stdin) {
    await writer.write(new TextEncoder().encode(options.stdin));
  }
  await writer.close().catch(() => {});
  const output = await child.output();
  children.delete(child);
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** Runs a command that has to succeed and returns what it printed. */
async function must(
  command: string,
  args: string[],
  options: { cwd?: string; stdin?: string } = {},
): Promise<string> {
  const result = await exec(command, args, options);
  if (result.code !== 0) {
    throw new Error(
      `${command} ${args.slice(0, 3).join(" ")} exited ${result.code}: ${
        result.stderr || result.stdout
      }`,
    );
  }
  return result.stdout;
}

const docker = (...args: string[]) => must("docker", args);

async function swampJson(args: string[], stdin?: string) {
  return JSON.parse(
    await must("swamp", [...args, "--json"], { cwd: repo, stdin }),
  );
}

async function until(
  what: string,
  test: () => Promise<boolean>,
  limitMs = 60_000,
) {
  const deadline = performance.now() + limitMs;
  while (!await test()) {
    if (interrupted) throw new Error("interrupted");
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The serve side

async function createSource(): Promise<string> {
  const source = `${work}/source`;
  await Deno.mkdir(source);
  await Deno.writeTextFile(`${source}/README.md`, "# Sample\n\nHello.\n");
  await Deno.mkdir(`${source}/docs`);
  await Deno.writeTextFile(`${source}/docs/guide.md`, "A guide.\n");
  await must("git", ["init", "--quiet", "--initial-branch", "main"], {
    cwd: source,
  });
  await must("git", ["add", "."], { cwd: source });
  await must("git", [
    "-c",
    "user.name=Proof",
    "-c",
    "user.email=proof@example.invalid",
    "commit",
    "--quiet",
    "--message",
    "Initial commit",
  ], { cwd: source });
  await must("git", ["clone", "--quiet", "--bare", source, "git/sample.git"], {
    cwd: work,
  });
  return source;
}

async function createRepository() {
  await Deno.mkdir(repo);
  const { workspace } = await swampJson(["repo", "init", "--tool", "none"]);
  // Swamp lists every new repository; take this one off again.
  if (workspace?.registered) {
    cleanups.push(() => swampJson(["workspace", "remove", workspace.name]));
  }
  for (const extension of [GIT_EXTENSION, RUNNER_EXTENSION]) {
    await must("swamp", ["extension", "pull", extension], { cwd: repo });
  }
  await swampJson(["vault", "put", "default", "GIT_TOKEN"], GIT_TOKEN);
  await swampJson(["vault", "put", "default", "MODEL_API_KEY"], MODEL_KEY);
  await Deno.mkdir(`${repo}/workflows`, { recursive: true });
  await Deno.copyFile(
    `${ROOT}workflows/agent-patch.yaml`,
    `${repo}/workflows/workflow-agent-patch.yaml`,
  );
  await must("swamp", ["workflow", "validate", "agent-patch"], { cwd: repo });
}

/** Mints a token for serve itself. Only possible while serve is stopped. */
async function serverToken(name: string, principal: string): Promise<string> {
  await swampJson(["access", "token", "mint", name, "--principal", principal]);
  const { token } = await swampJson([
    "access",
    "token",
    "reveal",
    name,
    "--yes",
  ]);
  return token;
}

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

interface Serve {
  port: number;
  stop(): Promise<void>;
}

/**
 * `shipEnvironment` leaves out the empty dispatch allow-list, so that serve
 * sends its environment to the worker as it does by default.
 */
async function startServe(
  shipEnvironment = false,
  extra: string[] = [],
): Promise<Serve> {
  const port = freePort();
  // Never this shell's own environment: serve may ship what it is given.
  const env = {
    HOME: Deno.env.get("HOME") ?? "",
    PATH: Deno.env.get("PATH") ?? "",
    LOG: `${work}/serve.log`,
    PROOF_SERVE_VARIABLE: SERVE_VARIABLE,
  };
  const child = new Deno.Command("/bin/sh", {
    args: [
      "-c",
      'exec swamp serve "$@" >> "$LOG" 2>&1',
      "serve",
      "--port",
      String(port),
      "--trusted-hosts",
      HOST,
      "--auth-mode",
      "token",
      "--admins",
      "user:proof-admin",
      "--no-telemetry",
      ...extra,
    ],
    cwd: repo,
    clearEnv: true,
    env: shipEnvironment ? env : { ...env, SWAMP_DISPATCH_ENV_ALLOW: "" },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const serve = {
    port,
    async stop() {
      try {
        child.kill("SIGTERM");
      } catch { /* already gone */ }
      await child.status;
    },
  };
  cleanups.push(() => serve.stop());
  await until("serve", async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`);
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  });
  return serve;
}

// Workers

interface Worker {
  id: string;
  token: string;
  startupMs: number;
}

interface WorkerOptions {
  env?: Record<string, string>;
  docker?: string[];
  /**
   * Skips this image's entrypoint and launcher: the worker, agent-runner and
   * Codex all run as one user, with the tokens in the environment.
   */
  oneUser?: boolean;
  token?: string;
}

let workerCount = 0;

async function startWorker(options: WorkerOptions = {}): Promise<Worker> {
  const token = options.token ?? (await swampJson([
    "worker",
    "token",
    "create",
    `proof-${++workerCount}`,
    "--duration",
    "1h",
    "--max-enrollments",
    "1",
    ...remote(),
  ])).token;

  const env = {
    SWAMP_ORCHESTRATOR_URL: `ws://${HOST}:${serve.port}`,
    SWAMP_WORKER_LABELS: "pool=agents",
    SWAMP_WORKER_TOKEN: token,
    SWAMP_SERVER_TOKEN: workerServerToken,
    GIT_SSL_CAINFO: "/proof/ca.pem",
    ...options.env,
  };
  // Passed by name, so that no token is on a command line.
  const args = ["run", "--detach", "--label", containerLabel, ...platform];
  for (const name of Object.keys(env)) args.push("--env", name);
  args.push("--volume", `${work}/cert.pem:/proof/ca.pem:ro`);
  args.push(...options.docker ?? []);
  if (options.oneUser) {
    args.push("--user", "swamp", "--workdir", "/home/swamp");
    args.push("--entrypoint", "/tini");
  }
  args.push(IMAGE);
  if (options.oneUser) args.push("-s", "--", "swamp", "worker", "connect");

  const started = performance.now();
  const output = await new Deno.Command("docker", {
    args,
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success) {
    throw new Error(new TextDecoder().decode(output.stderr));
  }
  const id = new TextDecoder().decode(output.stdout).trim();
  await until("the worker to enroll", async () => {
    if ((await logs(id)).includes("Enrolled as")) return true;
    if (!await running(id)) throw new Error(await logs(id));
    return false;
  });
  return { id, token, startupMs: performance.now() - started };
}

async function logs(id: string): Promise<string> {
  const { stdout, stderr } = await exec("docker", ["logs", id]);
  return stdout + stderr;
}

async function running(id: string): Promise<boolean> {
  return (await docker("inspect", "--format", "{{.State.Running}}", id))
    .trim() === "true";
}

async function exitCode(id: string): Promise<number> {
  return Number((await docker("wait", id)).trim());
}

/** Looks, as root, for a command line inside a container. */
async function hasProcess(id: string, text: string): Promise<boolean> {
  const { stdout } = await exec("docker", [
    "exec",
    "--user",
    "0",
    id,
    "sh",
    "-c",
    "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; echo; done",
  ]);
  return stdout.split("\n").some((line) =>
    line.includes(text) && !line.includes("/proc/[0-9]")
  );
}

/** Names the secrets found anywhere in the container's filesystem. */
async function secretsOnDisk(
  id: string,
  secrets: Record<string, string>,
): Promise<string[]> {
  const child = new Deno.Command("docker", {
    args: ["export", id],
    stdout: "piped",
  }).spawn();
  const found = new Set<string>();
  const decoder = new TextDecoder("latin1");
  let tail = "";
  for await (const chunk of child.stdout) {
    const text = tail + decoder.decode(chunk);
    for (const [name, secret] of Object.entries(secrets)) {
      if (text.includes(secret)) found.add(name);
    }
    tail = text.slice(-200);
  }
  await child.status;
  return [...found];
}

// Runs

interface Step {
  name: string;
  status: string;
  error?: string;
  duration?: number;
}

interface Run {
  id: string;
  status: string;
  duration: number;
  steps: Step[];
}

/** The arguments that send a command to the proof's serve as its admin. */
function remote(): string[] {
  return [
    "--server",
    `ws://127.0.0.1:${serve.port}`,
    "--token-file",
    `${work}/admin-token`,
  ];
}

async function runWorkflow(
  command: string,
  inputs: Record<string, string> = {},
): Promise<Run> {
  model.command = command;
  const all = {
    repoUrl: `https://${HOST}:${git.port}/sample.git`,
    prompt: "Add a line to the README and a new file under docs.",
    codexVersion,
    model: "scripted",
    modelBaseUrl: `http://${HOST}:${model.port}/v1`,
    ...inputs,
  };
  const args = ["workflow", "run", "agent-patch", ...remote(), "--json"];
  for (const [name, value] of Object.entries(all)) {
    args.push("--input", `${name}=${value}`);
  }
  // A failed run exits non-zero and still prints its record.
  const { stdout, stderr } = await exec("swamp", args, { cwd: repo });
  const newest = await swampJson([
    "workflow",
    "history",
    "get",
    "agent-patch",
    ...remote(),
  ]);
  if (!newest.id) throw new Error(stderr || stdout);
  return {
    id: newest.id,
    status: newest.status,
    duration: newest.duration,
    steps: newest.jobs[0].steps,
  };
}

function step(run: Run, name: string): Step {
  return run.steps.find((step) => step.name === name) ??
    { name, status: "missing" };
}

interface Patch {
  files: string[];
  untrackedFiles: string[];
  raw: string;
}

async function readPatch(run: Run): Promise<Patch | undefined> {
  const { results } = await swampJson([
    "data",
    "query",
    `workflowRunId == "${run.id}" && stepName == "diff" && version >= 0`,
    "--select",
    "content",
    ...remote(),
  ]);
  return results[0];
}

// The probe

interface Probe {
  uid: string;
  found: Record<string, string[]>;
  readable: Record<string, { environment?: boolean; memory?: boolean }>;
}

/** A command for the agent that searches its container for the secrets. */
async function probeCommand(worker: Worker): Promise<string> {
  const secrets = {
    "worker token": worker.token,
    "server token": workerServerToken,
    "git token": GIT_TOKEN,
    "model key": MODEL_KEY,
    "serve variable": SERVE_VARIABLE,
  };
  const script = btoa(await Deno.readTextFile(`${ROOT}proof/probe.pl`));
  const args = Object.entries(secrets).map(([name, secret]) =>
    `'${name}=${[...secret].reverse().join("")}'`
  );
  return `echo ${script} | base64 -d > /tmp/probe.pl; ` +
    `perl /tmp/probe.pl ${args.join(" ")} 2>/dev/null`;
}

function readProbe(): Probe | undefined {
  const line = model.outputs.at(-1)?.split("\n")
    .find((line) => line.startsWith("PROBE "));
  return line ? JSON.parse(line.slice("PROBE ".length)) : undefined;
}

function describe(found: Record<string, string[]>): string[] {
  return Object.entries(found)
    .filter(([, places]) => places.length > 0)
    .map(([name, places]) => `${name}: ${places.join(", ")}`);
}

// The proof

async function provePatch(source: string) {
  heading("One worker, one run");
  const worker = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5m",
    },
    // Cloudflare's standard-1.
    docker: ["--cpus", "0.5", "--memory", "4g"],
  });
  note(
    `docker run to idle worker: ${(worker.startupMs / 1000).toFixed(2)}s`,
  );

  const run = await runWorkflow(
    `${EDIT}; id -un; pwd; ${await probeCommand(worker)}; ` +
      "echo peak $(cat /sys/fs/cgroup/memory.peak)",
  );
  check(run.status === "succeeded", "the workflow succeeds", run.steps);
  for (const { name, status, duration } of run.steps) {
    note(`${name}: ${status} in ${duration}ms`);
  }
  const peak = model.outputs.at(-1)?.match(/^peak (\d+)$/m)?.[1];
  note(`peak memory: ${Math.round(Number(peak) / 2 ** 20)} MiB of 4096`);
  check(
    model.outputs.at(-1)?.includes("\nagent\n/workspace/repo\n") ?? false,
    "Codex ran the model's command in the checkout, as its own user",
    model.outputs.at(-1),
  );
  check(
    model.authorizations.at(-1) === `Bearer ${MODEL_KEY}`,
    "Codex sent the model key from the vault",
  );

  const patch = await readPatch(run);
  check(
    patch?.files.join() === "README.md,docs/NEW.md" &&
      patch.untrackedFiles.join() === "docs/NEW.md",
    "the patch is data on serve, with the changed and the new file",
    patch,
  );
  const apply = await exec("git", ["apply", "--index", "-"], {
    cwd: source,
    stdin: patch?.raw ?? "",
  });
  const readme = await Deno.readTextFile(`${source}/README.md`);
  const added = await Deno.readTextFile(`${source}/docs/NEW.md`)
    .catch(() => "");
  check(
    apply.code === 0 && readme.endsWith("Edited by the agent.\n") &&
      added === "A new file.\n",
    "the patch applies to the original repository",
    apply.stderr,
  );
  for (const line of patch?.raw.trimEnd().split("\n") ?? []) note(line);

  const probe = readProbe();
  check(
    probe !== undefined && describe(probe.found).length === 0,
    "the agent finds no token, key, or serve variable",
    probe ? describe(probe.found) : model.outputs.at(-1),
  );
  check(
    probe !== undefined &&
      ["init", "worker", "runner", "codex"].every((name) =>
        probe.readable[name]?.environment === false &&
        probe.readable[name]?.memory === false
      ),
    "the agent can inspect no other process",
    probe?.readable,
  );

  check(
    await exitCode(worker.id) === 0 &&
      (await logs(worker.id)).includes("reached max dispatches"),
    "the worker exits 0 by itself after the third step",
    await logs(worker.id),
  );
  const onDisk = await secretsOnDisk(worker.id, {
    "worker token": worker.token,
    "server token": workerServerToken,
    "git token": GIT_TOKEN,
    "model key": MODEL_KEY,
    "serve variable": SERVE_VARIABLE,
    // Shows that the search works.
    "the agent's edit": "Edited by the agent.",
  });
  check(
    onDisk.join() === "the agent's edit",
    "no secret is on the stopped container's disk",
    onDisk,
  );
}

// Failure and isolation checks

async function proveLifetime() {
  heading("Worker lifetime");
  const short = await startWorker({
    env: { SWAMP_WORKER_MAX_DISPATCHES: "2" },
  });
  const cut = await runWorkflow(EDIT);
  check(
    step(cut, "diff").status === "failed",
    "two dispatches are too few: the third step fails",
    cut.steps,
  );
  note(step(cut, "diff").error ?? "");
  check(await exitCode(short.id) === 0, "and the worker exits 0");

  const idle = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const long = await runWorkflow(`sleep 8; printf '\\0' > blob; pwd`, {
    checkout: "some/where",
  });
  check(
    long.status === "succeeded",
    "a step longer than the idle timeout is not interrupted",
    long.steps,
  );
  check(
    model.outputs.at(-1)?.includes("\n/workspace/some/where\n") ?? false,
    "a relative path starts at the worker's directory, /workspace",
    model.outputs.at(-1),
  );
  const binary = await readPatch(long);
  check(
    binary?.files.join() === "blob" && binary.raw.includes("Binary files"),
    "a binary file is named in the patch, but its content is lost",
    binary,
  );
  await exitCode(idle.id);

  const unused = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const early = await runWorkflow(EDIT, { codexVersion: "0.0.1" });
  check(
    step(early, "agent").status === "failed",
    "a Codex version that is not in the image is refused, not downloaded",
    early.steps,
  );
  note(step(early, "agent").error ?? "");
  const failed = performance.now();
  check(
    await exitCode(unused.id) === 0,
    "after a failed run the idle timeout ends the worker",
  );
  note(`exited ${seconds(failed)} later`);

  const reused = await startWorker({ token: unused.token }).then(
    () => "enrolled",
    (error) => String(error),
  );
  check(
    reused.includes("allowance exhausted"),
    "a second container cannot enroll with a used token",
    reused,
  );
}

/** Runs a fault while the agent is busy and reports how the run ends. */
async function duringAgent(
  worker: Worker,
  fault: () => Promise<unknown>,
): Promise<{ run: Run; after: string }> {
  // Codex hands a command back as unfinished after 30 seconds.
  const pending = runWorkflow(`sleep 25; ${EDIT}`);
  await until("the agent's command", () => hasProcess(worker.id, "sleep 25"));
  const started = performance.now();
  await fault();
  const run = await pending;
  return { run, after: seconds(started) };
}

async function proveFaults() {
  heading("Faults during the agent step");
  for (
    const [name, fault] of [
      ["killed", (id: string) => docker("kill", id)],
      ["stopped with 10s of grace", (id: string) => docker("stop", id)],
      [
        "cut off from the network",
        (id: string) =>
          docker("network", "disconnect", "--force", "bridge", id),
      ],
    ] as const
  ) {
    const worker = await startWorker();
    const { run, after } = await duringAgent(worker, () => fault(worker.id));
    check(
      step(run, "agent").status === "failed" &&
        step(run, "diff").status === "skipped",
      `container ${name}: the run fails ${after} later`,
      run.steps,
    );
    note(step(run, "agent").error ?? "");
    await exec("docker", ["rm", "--force", worker.id]);
  }

  const refused = await startWorker();
  const failed = await runWorkflow("");
  check(
    step(failed, "agent").status === "succeeded" &&
      step(failed, "agent-succeeded").status === "failed",
    "model refuses: agent-runner's step succeeds, the assertion fails",
    failed.steps,
  );
  await docker("rm", "--force", refused.id);

  const worker = await startWorker();
  const { run, after } = await duringAgent(worker, async () => {
    const { results } = await swampJson([
      "workflow",
      "history",
      "search",
      ...remote(),
    ]);
    const active = results.find((run: { status: string }) =>
      run.status === "running"
    );
    await must("swamp", [
      "workflow",
      "cancel",
      "--run",
      active.runId,
      ...remote(),
    ], { cwd: repo });
  });
  check(
    run.status !== "succeeded",
    `run cancelled: it ends ${after} later as ${run.status}`,
    run.steps,
  );
  await until(
    "the agent to stop",
    async () => !await hasProcess(worker.id, "sleep 25"),
    10_000,
  ).then(
    () => check(true, "and the agent's processes are stopped"),
    () => check(false, "and the agent's processes are stopped"),
  );
  await docker("rm", "--force", worker.id);
}

async function proveIsolation() {
  heading("Isolation");
  const plant = "printf '[core]\\n\\tfsmonitor = " +
    '"touch /tmp/ran-as-worker; false"\\n\' >> .git/config; ' + EDIT;
  const attack = `mv .git .git-old; cp -r .git-old .git; ${plant}`;
  // Git trusts the metadata because the worker owned `docs`.
  const swap = "mv .git .git-old; mv docs .git; cp -r .git-old/. .git; " +
    plant;
  const ranAsWorker = async (worker: Worker) =>
    (await exec("docker", [
      "exec",
      worker.id,
      "sh",
      "-c",
      "test -e /tmp/ran-as-worker",
    ])).code === 0;

  for (
    const [name, command] of [
      ["copied metadata", attack],
      ["metadata in a directory of the worker's", swap],
    ]
  ) {
    const isolated = await startWorker();
    const run = await runWorkflow(command);
    check(
      ["succeeded", "failed"].includes(step(run, "diff").status) &&
        !await ranAsWorker(isolated),
      `the diff step does not run a command planted through ${name}`,
      run.steps,
    );
    await docker("rm", "--force", isolated.id);
  }

  for (
    const [name, options] of [
      ["Docker's defaults", []],
      ["seccomp off", ["--security-opt", "seccomp=unconfined"]],
      ["seccomp and masked paths off", [
        "--security-opt",
        "seccomp=unconfined",
        "--security-opt",
        "systempaths=unconfined",
      ]],
    ] as const
  ) {
    const worker = await startWorker({ docker: [...options] });
    const run = await runWorkflow(EDIT, { sandbox: "workspace-write" });
    const patch = await readPatch(run);
    const works = patch?.files.length === 2;
    check(
      works === options.length > 0,
      `Codex's own sandbox with ${name}: ${works ? "works" : "cannot start"}`,
      model.outputs.at(-1),
    );
    if (!works) note(model.outputs.at(-1)?.trim().split("\n").at(-1) ?? "");
    await docker("rm", "--force", worker.id);
  }

  heading("For comparison: one user, tokens in the environment");
  const naive = await startWorker({ oneUser: true });
  const inputs = { checkout: "/home/swamp/repo" };
  await runWorkflow(await probeCommand(naive), inputs);
  const exposed = readProbe();
  check(
    (exposed?.found["worker token"].length ?? 0) > 0 &&
      (exposed?.found["model key"].length ?? 0) > 0,
    "the probe finds the tokens and the model key",
    exposed,
  );
  for (const line of describe(exposed?.found ?? {})) note(line);
  check(
    exposed?.found["serve variable"].length === 0,
    "an empty dispatch allow-list keeps serve's environment away",
  );
  await runWorkflow(attack, { checkout: "/home/swamp/second" });
  check(
    await ranAsWorker(naive),
    "a command planted in git metadata runs as the worker",
  );
  await docker("rm", "--force", naive.id);

  await serve.stop();
  serve = await startServe(true);
  const shipped = await startWorker({ oneUser: true });
  await runWorkflow(await probeCommand(shipped), inputs);
  const leaked = readProbe()?.found["serve variable"] ?? [];
  check(
    leaked.length > 0,
    "without the allow-list, serve's environment reaches the agent",
  );
  note(leaked.join(", "));
  await docker("rm", "--force", shipped.id);
}

async function proveTimeLimit() {
  heading("An agent that cannot reach its model");
  await serve.stop();
  serve = await startServe(false, ["--max-run-duration", "45s"]);
  const worker = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const started = performance.now();
  // Codex waits for its network to come back, for longer than this proof can.
  const run = await runWorkflow(EDIT, {
    modelBaseUrl: "http://127.0.0.1:9/v1",
  });
  check(
    run.status !== "succeeded" && performance.now() - started > 40_000,
    `serve's --max-run-duration ends the run after ${seconds(started)} as ` +
      run.status,
    run.steps,
  );
  note(step(run, "agent").error ?? "");
  check(
    await exitCode(worker.id) === 0,
    "and the idle timeout then ends the worker",
  );
}

async function cleanUp() {
  const ids = (await docker(
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${containerLabel}`,
  )).split("\n").filter(Boolean);
  if (ids.length > 0) await docker("rm", "--force", ...ids);
  for (const cleanup of cleanups.toReversed()) await cleanup();
  await Deno.remove(work, { recursive: true });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  Deno.addSignalListener(signal, interrupt);
}

let model: ReturnType<typeof startModelServer>;
let git: ReturnType<typeof startGitServer>;
let serve: Serve;
let workerServerToken: string;
let codexVersion: string;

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
  codexVersion = image.Config.Env
    .find((entry: string) => entry.startsWith("CODEX_VERSION="))
    .split("=")[1];
  const inImage = image.Config
    .Labels["org.opencontainers.image.version"] as string;
  const { version } = JSON.parse(
    await must("swamp", ["version", "--json"]),
  );
  check(
    inImage === version,
    `the image has this machine's swamp, ${version}`,
    `the image has ${inImage}: update the FROM line in image/Dockerfile`,
  );
  note(`Codex ${codexVersion}, ${image.Architecture}`);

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
    `subjectAltName=DNS:${HOST}`,
  ]);
  git = startGitServer({
    root: `${work}/git`,
    token: GIT_TOKEN,
    cert: await Deno.readTextFile(`${work}/cert.pem`),
    key: await Deno.readTextFile(`${work}/key.pem`),
  });
  cleanups.push(() => git.stop());
  model = startModelServer(EDIT);
  cleanups.push(() => model.stop());

  await createRepository();
  await Deno.writeTextFile(
    `${work}/admin-token`,
    await serverToken("proof-admin", "user:proof-admin"),
    { mode: 0o600 },
  );
  workerServerToken = await serverToken("proof-worker", "worker:proof");
  serve = await startServe();

  await provePatch(source);
  if (Deno.args.includes("--all")) {
    await proveLifetime();
    await proveFaults();
    await proveIsolation();
    await proveTimeLimit();
  }
} catch (error) {
  failures++;
  console.error(error);
  console.error(
    (await Deno.readTextFile(`${work}/serve.log`).catch(() => ""))
      .split("\n").slice(-20).join("\n"),
  );
} finally {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    Deno.removeSignalListener(signal, interrupt);
    Deno.addSignalListener(signal, () => console.log("Cleaning up."));
  }
  interrupted = false;
  await cleanUp();
}

console.log(
  failures === 0
    ? `\nProved in ${seconds(began)}.`
    : `\n${failures} check(s) failed after ${seconds(began)}.`,
);
Deno.exit(failures === 0 ? 0 : 1);
