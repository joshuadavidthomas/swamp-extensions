/**
 * What the proofs share: a throwaway swamp repository with a real serve, a
 * private git server, a scripted model, and commands that read what happened.
 */

import { parse, stringify } from "jsr:@std/yaml@1.3.0";
import type { startGitServer } from "./git_server.ts";
import type { startModelServer } from "./model_server.ts";

export const ROOT = new URL("../", import.meta.url).pathname;
export const IMAGE = "cloudflare-swamp-worker:proof";
export const GIT_EXTENSION = "@swamp/git@2026.12.15.1";
export const RUNNER_EXTENSION = "@swamp/agent-runner@2026.12.11.1";
/** How a container reaches this machine. */
export const HOST = "host.docker.internal";

// Stand-ins for real secrets, made up for each run.
export const GIT_TOKEN = `canary-git-${crypto.randomUUID()}`;
export const MODEL_KEY = `canary-model-${crypto.randomUUID()}`;
export const SERVE_VARIABLE = `canary-serve-${crypto.randomUUID()}`;

export const POOL_TOKEN = `canary-pool-${crypto.randomUUID()}`;
export const LOGIN_SECRET = `canary-login-${crypto.randomUUID()}`;

/** Fixed for each run, because the pool's definition has both. */
export const SERVE_PORT = freePort();
export const APP_PORT = freePort();
/** A stand-in for everything that can be at a wrong address; see pool.ts. */
export const IMPOSTOR_PORT = freePort();

export const EDIT = "printf 'Edited by the agent.\\n' >> README.md; " +
  "mkdir -p docs; printf 'A new file.\\n' > docs/NEW.md";

export const platform = Deno.args.filter((arg) =>
  arg.startsWith("--platform=")
);

/** What the proofs start once and share. */
export interface State {
  serve: Serve;
  model: ReturnType<typeof startModelServer>;
  git: ReturnType<typeof startGitServer>;
  /** A token without grants, for workers started without the pool. */
  workerServerToken: string;
  codexVersion: string;
  claudeVersion: string;
  failures: number;
  interrupted: boolean;
}

export const state = { failures: 0, interrupted: false } as State;

export const work = await Deno.makeTempDir({ prefix: "swamp-worker-proof-" });
export const repo = `${work}/repo`;
export const containerLabel = `swamp-worker-proof=${crypto.randomUUID()}`;
export const cleanups: (() => Promise<unknown>)[] = [];

// Output

export function heading(text: string) {
  console.log(`\n${text}`);
}

export type Detail =
  | string
  | string[]
  | Step[]
  | Patch
  | Probe
  | Probe["readable"];

export function check(passed: boolean, text: string, detail: Detail = "") {
  if (!passed) state.failures++;
  console.log(`  ${passed ? "ok  " : "FAIL"} ${text}`);
  if (!passed) console.log(`       ${JSON.stringify(detail).slice(0, 2000)}`);
}

export function note(text: string) {
  console.log(`       ${text}`);
}

export function seconds(since: number): string {
  return `${((performance.now() - since) / 1000).toFixed(1)}s`;
}

// Commands

const children = new Set<Deno.ChildProcess>();

/** Ends the proof at its next step; the cleanup at the end still runs. */
export function interrupt() {
  state.interrupted = true;
  for (const child of children) child.kill("SIGTERM");
}

export interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

export async function exec(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    stdin?: string;
    env?: Record<string, string>;
  } = {},
): Promise<Output> {
  if (state.interrupted) throw new Error("interrupted");
  const child = new Deno.Command(command, {
    args,
    cwd: options.cwd,
    env: options.env ? { ...Deno.env.toObject(), ...options.env } : undefined,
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

/** Calls a method of a behavior in serve; undefined when it wrote nothing. */
export async function runMethod(
  behavior: string,
  method: string,
  inputs: Record<string, string | number | boolean> = {},
) {
  const { code, stdout, stderr } = await exec("swamp", [
    "behavior",
    "run",
    behavior,
    method,
    ...Object.entries(inputs).flatMap(([key, value]) => [
      "--input",
      `${key}=${value}`,
    ]),
    ...remote(),
    "--json",
  ], { cwd: repo });
  if (code !== 0) {
    const [, error = stderr] = /"error": (".*")/.exec(stderr) ?? [];
    return { error: error.startsWith('"') ? JSON.parse(error) : error };
  }
  return { data: JSON.parse(stdout).dataArtifacts[0]?.attributes };
}

/** Runs a command that has to succeed and returns what it printed. */
export async function must(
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

export const docker = (...args: string[]) => must("docker", args);

export async function swampJson(args: string[], stdin?: string) {
  return JSON.parse(
    await must("swamp", [...args, "--json"], { cwd: repo, stdin }),
  );
}

export async function until(
  what: string,
  test: () => Promise<boolean>,
  limitMs = 60_000,
) {
  const deadline = performance.now() + limitMs;
  while (!await test()) {
    if (state.interrupted) throw new Error("interrupted");
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The serve side

export async function createSource(): Promise<string> {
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

export async function createRepository() {
  await Deno.mkdir(repo);
  const { workspace } = await swampJson(["repo", "init", "--tool", "none"]);
  // Swamp lists every new repository; take this one off again.
  if (workspace?.registered) {
    cleanups.push(() => swampJson(["workspace", "remove", workspace.name]));
  }
  for (const extension of [GIT_EXTENSION, RUNNER_EXTENSION]) {
    await must("swamp", ["extension", "pull", extension], { cwd: repo });
  }
  await swampJson(["extension", "source", "add", ROOT]);
  await swampJson(["vault", "put", "default", "GIT_TOKEN"], GIT_TOKEN);
  await swampJson(["vault", "put", "default", "MODEL_API_KEY"], MODEL_KEY);
  await swampJson(["vault", "put", "default", "POOL_TOKEN"], POOL_TOKEN);
  await swampJson(["vault", "put", "default", "LOGIN_SECRET"], LOGIN_SECRET);
  const impostor = `ws://${HOST}:${IMPOSTOR_PORT}`;
  const login = [
    "serveHeaders.CF-Access-Client-Secret=" +
    '${{ vault.get("default", "LOGIN_SECRET") }}',
  ];
  await createPool("pool", `ws://${HOST}:${SERVE_PORT}`);
  await createPool("pool-unreachable", `ws://${HOST}:1`);
  await createPool("pool-login", `${impostor}/login`);
  await createPool("pool-headers", `${impostor}/login`, login);
  await createPool("pool-website", `${impostor}/website`);
  await createPool("pool-open", `${impostor}/open`);
  await Deno.mkdir(`${repo}/workflows`, { recursive: true });
  const example = await Deno.readTextFile(`${ROOT}workflows/agent-patch.yaml`);
  const workflows = {
    "agent-patch": example,
    "agent-direct": stringify(withoutPool(example)),
  };
  for (const [name, text] of Object.entries(workflows)) {
    await Deno.writeTextFile(`${repo}/workflows/workflow-${name}.yaml`, text);
  }
}

async function createPool(name: string, serveUrl: string, more: string[] = []) {
  const globals = [
    `url=http://127.0.0.1:${APP_PORT}`,
    'token=${{ vault.get("default", "POOL_TOKEN") }}',
    `serveUrl=${serveUrl}`,
    ...more,
  ];
  await swampJson([
    "behavior",
    "create",
    "@josh/cloudflare-swamp-worker/pool",
    name,
    ...globals.flatMap((argument) => ["--global-arg", argument]),
  ]);
}

/**
 * The example's agent job alone, for workers that the proof starts itself, with
 * inputs for what the checks of the image vary.
 */
function withoutPool(example: string) {
  // deno-lint-ignore no-explicit-any
  const workflow = parse(example) as any;
  const job = workflow.jobs.find(({ name }: Step) => name === "patch");
  const [checkout, agent] = job.steps;
  workflow.id = crypto.randomUUID();
  workflow.name = "agent-direct";
  workflow.jobs = [job];
  delete job.dependsOn;
  job.labels = { pool: "agents" };
  checkout.task.inputs.path = "${{ inputs.checkout }}";
  agent.task.globalArgs.version = "${{ inputs.version }}";
  agent.task.inputs.providerConfig.codex.sandbox = "${{ inputs.sandbox }}";
  Object.assign(workflow.inputs.properties, {
    version: { type: "string" },
    checkout: { type: "string", default: "/workspace/repo" },
    sandbox: { type: "string", default: "danger-full-access" },
  });
  return workflow;
}

/** Mints a token for serve itself. Only possible while serve is stopped. */
export async function serverToken(
  name: string,
  principal: string,
): Promise<string> {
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

export function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr as Deno.NetAddr;
  listener.close();
  return port;
}

export interface Serve {
  port: number;
  stop(): Promise<void>;
  /** As `kill -9` does. */
  kill(): Promise<void>;
}

export interface ServeOptions {
  /** Leaves out the empty dispatch allow-list, which is serve's default. */
  shipEnvironment?: boolean;
  extra?: string[];
  port?: number;
}

export async function startServe(
  { shipEnvironment = false, extra = [], port = SERVE_PORT }: ServeOptions = {},
): Promise<Serve> {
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
  const end = async (signal: Deno.Signal) => {
    try {
      child.kill(signal);
    } catch { /* already gone */ }
    await child.status;
  };
  const serve = {
    port,
    stop: () => end("SIGTERM"),
    kill: () => end("SIGKILL"),
  };
  cleanups.push(serve.stop);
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

export interface Worker {
  id: string;
  token: string;
  startupMs: number;
}

export interface WorkerOptions {
  env?: Record<string, string>;
  docker?: string[];
  /**
   * Skips this image's entrypoint and launcher: the worker, agent-runner and
   * Codex all run as one user, with the tokens in the environment.
   */
  oneUser?: boolean;
  token?: string;
  /** Arguments after the image, for an entrypoint wrapper such as setpriv. */
  command?: string[];
}

let workerCount = 0;

export async function startWorker(
  options: WorkerOptions = {},
): Promise<Worker> {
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
    SWAMP_ORCHESTRATOR_URL: `ws://${HOST}:${state.serve.port}`,
    SWAMP_WORKER_LABELS: "pool=agents",
    SWAMP_WORKER_TOKEN: token,
    SWAMP_SERVER_TOKEN: state.workerServerToken,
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
  else if (options.command) args.push(...options.command);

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

export async function logs(id: string): Promise<string> {
  const { stdout, stderr } = await exec("docker", ["logs", id]);
  return stdout + stderr;
}

export async function running(id: string): Promise<boolean> {
  return (await docker("inspect", "--format", "{{.State.Running}}", id))
    .trim() === "true";
}

export async function exitCode(id: string): Promise<number> {
  return Number((await docker("wait", id)).trim());
}

/** Looks, as root, for a command line inside a container. */
export async function hasProcess(id: string, text: string): Promise<boolean> {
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

/** The tokens of a worker that the proof started itself. */
export const tokensOf = ({ token }: Worker) => ({
  "worker token": token,
  "server token": state.workerServerToken,
});

/** Names the secrets found anywhere in the container's filesystem. */
export async function secretsOnDisk(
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

export interface Step {
  name: string;
  status: string;
  error?: string;
  duration?: number;
}

export interface Run {
  id: string;
  status: string;
  duration: number;
  steps: Step[];
}

/** The arguments that send a command to the proof's serve as its admin. */
export function remote(): string[] {
  return [
    "--server",
    `ws://127.0.0.1:${state.serve.port}`,
    "--token-file",
    `${work}/admin-token`,
  ];
}

/** The example workflow's name. */
export const EXAMPLE = "@josh/cloudflare-swamp-worker/agent-patch";

interface WorkflowInputs {
  [name: string]: string;
}

export async function runWorkflow(
  command: string,
  inputs: Record<string, string> = {},
  workflow = "agent-direct",
): Promise<Run> {
  state.model.command = command;
  const all: WorkflowInputs = {
    repoUrl: `https://${HOST}:${state.git.port}/sample.git`,
    prompt: "Add a line to the README and a new file under docs.",
    model: "scripted",
    modelBaseUrl: `http://${HOST}:${state.model.port}/v1`,
  };
  if (workflow === "agent-direct") all.version = state.codexVersion;
  Object.assign(all, inputs);
  const args = ["workflow", "run", workflow, ...remote(), "--json"];
  for (const [name, value] of Object.entries(all)) {
    args.push("--input", `${name}=${value}`);
  }
  // A failed run exits non-zero and still prints its record.
  const { stdout, stderr } = await exec("swamp", args, { cwd: repo });
  const newest = await swampJson([
    "workflow",
    "history",
    "get",
    workflow,
    ...remote(),
  ]);
  if (!newest.id) throw new Error(stderr || stdout);
  return {
    id: newest.id,
    status: newest.status,
    duration: newest.duration,
    steps: newest.jobs.flatMap(({ steps }: Run) => steps),
  };
}

export function step(run: Run, name: string): Step {
  return run.steps.find((step) => step.name === name) ??
    { name, status: "missing" };
}

export interface Patch {
  files: string[];
  untrackedFiles: string[];
  raw: string;
}

export async function readPatch(run: Run): Promise<Patch | undefined> {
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

export interface Probe {
  uid: string;
  found: Record<string, string[]>;
  readable: Record<string, { environment?: boolean; memory?: boolean }>;
}

/** A command for the agent that searches its container for the secrets. */
export async function probeCommand(
  tokens: Record<string, string>,
): Promise<string> {
  const secrets = {
    ...tokens,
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

export function readProbe(): Probe | undefined {
  const line = state.model.outputs.at(-1)?.split("\n")
    .find((line) => line.startsWith("PROBE "));
  return line ? JSON.parse(line.slice("PROBE ".length)) : undefined;
}

export function describe(found: Record<string, string[]>): string[] {
  return Object.entries(found)
    .filter(([, places]) => places.length > 0)
    .map(([name, places]) => `${name}: ${places.join(", ")}`);
}

export async function cleanUp() {
  const ids = (await docker(
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${containerLabel}`,
  )).split("\n").filter(Boolean);
  if (ids.length > 0) await docker("rm", "--force", ...ids);
  for (const cleanup of cleanups.toReversed()) {
    await cleanup().catch((error) => {
      state.failures++;
      console.error("cleanup failed:", error);
    });
  }
  await Deno.remove(work, { recursive: true });
}
