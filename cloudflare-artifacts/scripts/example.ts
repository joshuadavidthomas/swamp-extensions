// SPDX-License-Identifier: MIT
/**
 * Runs the `code-task` workflow against local Workers, with a real Workers AI
 * prompt through the agents app.
 *
 *   deno task example
 *   deno task example --dry
 *
 * It copies the Artifacts simulator and the sibling `cloudflare-agents/app`
 * app into one temporary Cloudflare Vite project and starts both Workers in
 * one `npx cf dev` session, so their Artifacts bindings share the same local
 * namespace. A throwaway Swamp repository and a dirty Git checkout are made in
 * the system temporary directory, the workflow runs once, and the patch is
 * checked with `git apply --check`. Everything is stopped and removed
 * afterwards.
 *
 * It needs `npm ci` in `../cloudflare-agents/app/`, a signed-in `swamp`, and
 * `cf` with Workers AI access, `git`, and `grep`. `--dry` stops right before
 * the prompt and spends nothing. Set `CLOUDFLARE_AGENTS_DIR` to point at
 * another checkout of the agents extension.
 *
 * @module
 */
import { z } from "npm:zod@4";

const ROOT = new URL("..", import.meta.url).pathname;
const AGENTS = (() => {
  const dir = Deno.env.get("CLOUDFLARE_AGENTS_DIR") ??
    new URL("../../cloudflare-agents/", import.meta.url).pathname;
  return dir.endsWith("/") ? dir : `${dir}/`;
})();
const PORT = 8941;
const API = `http://127.0.0.1:${PORT}/client/v4`;
const APP = `http://127.0.0.1:${PORT}`;
const WORKFLOW = "@josh/cloudflare-artifacts/code-task";
const PROMPT =
  "In greet.py, make greet() end its result with an exclamation mark. Also create CHANGES.md with one line that says: greet is louder.";
const APP_NAME = "example-agents";
const CONTAINER = `${APP_NAME}-piagent`;
const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

/** JSON whose shape the checks below decide. */
// deno-lint-ignore no-explicit-any
type Json = any;

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const secrets: string[] = [];

function redact(text: string): string {
  return secrets.reduce(
    (shown, secret) => shown.replaceAll(secret, "[redacted]"),
    text,
  );
}

function check(ok: boolean, what: string, detail = ""): asserts ok {
  if (!ok) {
    throw new Error(`${what}${detail ? `: ${redact(detail)}` : ""}`);
  }
  console.log(`  ok  ${what}`);
}

async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** A process and all its descendants: dev servers leave `workerd` behind. */
async function tree(root: number): Promise<number[]> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-axo", "pid=,ppid="],
  }).output();
  const rows = decode(stdout).trim().split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([id, ppid]) => Number.isInteger(id) && Number.isInteger(ppid));
  const found = [root];
  for (const pid of found) {
    found.push(...rows.filter(([, ppid]) => ppid === pid).map(([id]) => id));
  }
  return found;
}

async function killTree(child: Deno.ChildProcess): Promise<void> {
  for (const pid of await tree(child.pid)) {
    try {
      Deno.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await child.status;
}

async function portFree(port: number): Promise<boolean> {
  try {
    const connection = await Deno.connect({ hostname: "127.0.0.1", port });
    connection.close();
    return false;
  } catch {
    return true;
  }
}

function parseJson(text: string): Json {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const parts = trimmed.split(/^(?=\{)/m).filter(Boolean);
    return JSON.parse(parts.at(-1)!);
  }
}

/** Run `swamp` in one repository and capture its JSON output. */
class Swamp {
  constructor(
    readonly dir: string,
    private readonly env: Record<string, string>,
  ) {}

  async exec(args: string[], stdin = "") {
    const child = new Deno.Command("swamp", {
      args: [...args, "--json"],
      cwd: this.dir,
      env: this.env,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(stdin));
      await writer.close();
    } catch {
      // The command may have exited before reading stdin.
    }
    const { success, stdout, stderr } = await child.output();
    return {
      success,
      out: decode(stdout),
      err: decode(stderr),
    };
  }

  async json(args: string[], stdin = ""): Promise<Json> {
    const { success, out, err } = await this.exec(args, stdin);
    if (!success) {
      throw new Error(
        `swamp ${args.slice(0, 4).join(" ")}: ${
          redact(`${out}${err}`.slice(-2000))
        }`,
      );
    }
    return parseJson(out);
  }

  async text(args: string[], stdin = ""): Promise<string> {
    const { success, out, err } = await this.exec(args, stdin);
    if (!success) {
      throw new Error(
        `swamp ${args.slice(0, 4).join(" ")}: ${
          redact(`${out}${err}`.slice(-2000))
        }`,
      );
    }
    return out;
  }
}

interface DockerBefore {
  containers: Set<string>;
  images: Set<string>;
}

async function dockerContainers(): Promise<Map<string, string>> {
  const { success, stdout, stderr } = await new Deno.Command("docker", {
    args: ["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"],
  }).output();
  if (!success) throw new Error(`docker ps: ${decode(stderr)}`);
  const found = new Map<string, string>();
  for (const line of decode(stdout).split("\n")) {
    const [id, name = ""] = line.split("\t");
    if (id) found.set(id, name);
  }
  return found;
}

async function dockerImages(): Promise<Set<string>> {
  const { success, stdout, stderr } = await new Deno.Command("docker", {
    args: ["images", "--format", "{{.Repository}}:{{.Tag}}"],
  }).output();
  if (!success) throw new Error(`docker images: ${decode(stderr)}`);
  return new Set(decode(stdout).split("\n").filter(Boolean));
}

/** One `cf dev` session, killed together with its Vite and `workerd`. */
class CfDev {
  #child?: Deno.ChildProcess;
  #dockerBefore?: DockerBefore;
  #snapshotted = false;

  constructor(
    private readonly cwd: string,
    private readonly logPath: string,
    private readonly env: Record<string, string>,
  ) {}

  async #snapshotDocker(): Promise<void> {
    if (this.#snapshotted) return;
    this.#snapshotted = true;
    try {
      this.#dockerBefore = {
        containers: new Set((await dockerContainers()).keys()),
        images: await dockerImages(),
      };
    } catch {
      this.#dockerBefore = undefined;
    }
  }

  async start(): Promise<void> {
    await this.#snapshotDocker();
    const log = await Deno.open(this.logPath, {
      create: true,
      append: true,
      write: true,
    });
    this.#child = new Deno.Command("npx", {
      cwd: this.cwd,
      args: ["cf", "dev", "--port", `${PORT}`, "--host", "127.0.0.1"],
      env: this.env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const keep = async (output: ReadableStream<Uint8Array>) => {
      for await (const chunk of output) await log.write(chunk);
    };
    void Promise.allSettled([
      keep(this.#child.stdout),
      keep(this.#child.stderr),
    ]).then(() => log.close());
  }

  async #cleanDocker(): Promise<void> {
    const before = this.#dockerBefore;
    if (!before) return;
    try {
      const containers = await dockerContainers();
      for (const [id, name] of containers) {
        if (before.containers.has(id) || !name.includes(APP_NAME)) continue;
        await new Deno.Command("docker", { args: ["rm", "-f", id] }).output();
      }
      for (let pass = 0; pass < 3; pass++) {
        const images = await dockerImages();
        const added = [...images].filter((tag) =>
          !before.images.has(tag) && !tag.startsWith("<none>:")
        );
        if (!added.length) break;
        for (const tag of added) {
          await new Deno.Command("docker", { args: ["image", "rm", tag] })
            .output();
        }
      }
      const left = [...await dockerImages()].filter((tag) =>
        !before.images.has(tag) && !tag.startsWith("<none>:")
      );
      if (left.length) {
        throw new Error(`Docker images left behind: ${left.join(", ")}`);
      }
    } catch (error) {
      if (
        error instanceof Error && error.message.startsWith("Docker images left")
      ) {
        throw error;
      }
      // Docker cleanup is best effort when Docker is not available.
    }
  }

  async stop(): Promise<void> {
    try {
      if (this.#child) {
        const child = this.#child;
        this.#child = undefined;
        await killTree(child);
      }
    } finally {
      await this.#cleanDocker();
    }
  }
}

async function requireFile(path: string, hint: string): Promise<void> {
  try {
    if ((await Deno.stat(path)).isFile) return;
  } catch {
    // Fall through to the hint.
  }
  throw new Error(`Missing ${path}. ${hint}`);
}

async function copyDir(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    const source = `${from}/${entry.name}`;
    const target = `${to}/${entry.name}`;
    if (entry.isDirectory) await copyDir(source, target);
    else if (entry.isFile) await Deno.copyFile(source, target);
  }
}

/** The main Worker only routes requests to the two auxiliary Workers. */
const ROUTER_SOURCE = `// SPDX-License-Identifier: MIT
interface WorkerBinding {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  SIMULATOR: WorkerBinding;
  APP: WorkerBinding;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/client/v4/")) {
      return await env.SIMULATOR.fetch(request);
    }
    return await env.APP.fetch(request);
  },
};
`;

/** The real app, plus a probe that proves its Artifacts binding sees a repo. */
const APP_ENTRY_SOURCE = `// SPDX-License-Identifier: MIT
import app from "./index.ts";

export * from "./index.ts";

interface RepoHandle {
  info(): Promise<{ name: string; remote: string }>;
}

interface EntryEnv {
  AGENT_TOKEN?: string;
  ARTIFACTS: {
    get(name: string): Promise<RepoHandle>;
  };
}

export default {
  async fetch(request: Request, env: EntryEnv, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/v3/probe-repo" && request.method === "GET") {
      if (
        request.headers.get("Authorization") !== "Bearer " + env.AGENT_TOKEN
      ) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const name = url.searchParams.get("name") ?? "";
      try {
        await using repo = await env.ARTIFACTS.get(name);
        const info = await repo.info();
        return Response.json({ name: info.name, remote: info.remote });
      } catch {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
    }
    return await app.fetch(request, env, ctx);
  },
};
`;

const MAIN_CONFIG = `// SPDX-License-Identifier: MIT
import { bindings, defineConfig, defineContainer } from "cf/config";

const container = defineContainer({
  name: "${CONTAINER}",
  schedulingPolicy: "durable-object",
  images: { app: { dockerfile: "./container/Dockerfile" } },
  observability: { logs: { enabled: true } },
});

export default defineConfig({
  worker: {
    name: "example-router",
    compatibilityDate: "2026-12-10",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    entrypoint: "router.ts",
    env: {
      SIMULATOR: bindings.worker({ worker: "example-simulator" }),
      APP: bindings.worker({ worker: "${APP_NAME}" }),
    },
  },
  containers: [container],
});
`;

const VITE_CONFIG = `// SPDX-License-Identifier: MIT
import { bindings } from "cf/config";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const state = process.env.SIMULATOR_STATE;
const apiToken = process.env.API_TOKEN ?? "";
const agentToken = process.env.SWAMP_AGENTS_AGENT_TOKEN ?? "";

export default defineConfig({
  plugins: [
    cloudflare({
      persistState: state ? { path: state } : undefined,
      types: { generate: false },
      auxiliaryWorkers: [
        {
          config: {
            name: "example-simulator",
            compatibilityDate: "2026-12-10",
            entrypoint: "simulator/src/index.ts",
            env: {
              ARTIFACTS: bindings.artifacts({
                namespace: "default",
                dev: { remote: false },
              }),
              API_TOKEN: bindings.text(apiToken),
              GIT_PROXY_ORIGIN: bindings.text(""),
            },
          },
        },
        {
          config: {
            name: "${APP_NAME}",
            compatibilityDate: "2026-12-10",
            compatibilityFlags: ["nodejs_compat", "experimental"],
            entrypoint: "app/src/example_entry.ts",
            workersDev: true,
            previewUrls: false,
            exports: {
              PiAgent: {
                type: "durable-object",
                storage: "sqlite",
                container: "${CONTAINER}",
              },
            },
            env: {
              PI_MODEL: bindings.text("${MODEL}"),
              AGENT_TOKEN: bindings.text(agentToken),
              SWAMP_DEPLOYMENT: bindings.text(
                "@josh/cloudflare-agents:example",
              ),
              ARTIFACTS: bindings.artifacts({
                namespace: "default",
                dev: { remote: false },
              }),
              AI: bindings.ai({ dev: { remote: true } }),
              VERSION: bindings.versionMetadata(),
              LOADER: bindings.workerLoader(),
              PiAgent: bindings.durableObject({
                worker: "${APP_NAME}",
                exportName: "PiAgent",
              }),
            },
          },
        },
      ],
    }),
  ],
});
`;

async function prepareProject(project: string): Promise<void> {
  await Deno.mkdir(`${project}/container`, { recursive: true });
  await Deno.mkdir(`${project}/simulator/src`, { recursive: true });
  await Deno.mkdir(`${project}/app/src`, { recursive: true });
  await Deno.copyFile(
    `${ROOT}simulator/src/index.ts`,
    `${project}/simulator/src/index.ts`,
  );
  await copyDir(`${AGENTS}app/src`, `${project}/app/src`);
  await Deno.copyFile(
    `${AGENTS}app/container/Dockerfile`,
    `${project}/container/Dockerfile`,
  );
  await Deno.copyFile(
    `${AGENTS}app/package.json`,
    `${project}/package.json`,
  );
  await Deno.copyFile(
    `${AGENTS}app/tsconfig.json`,
    `${project}/tsconfig.json`,
  );
  await Deno.writeTextFile(`${project}/cloudflare.config.ts`, MAIN_CONFIG);
  await Deno.writeTextFile(`${project}/vite.config.ts`, VITE_CONFIG);
  await Deno.writeTextFile(`${project}/router.ts`, ROUTER_SOURCE);
  await Deno.writeTextFile(
    `${project}/app/src/example_entry.ts`,
    APP_ENTRY_SOURCE,
  );
  await Deno.symlink(
    `${AGENTS}app/node_modules`,
    `${project}/node_modules`,
  );
}

async function simulatorCall(
  apiToken: string,
  method: string,
  path: string,
  body?: Json,
): Promise<Json> {
  const headers = new Headers({ Authorization: `Bearer ${apiToken}` });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reply = parseJson(await response.text());
  if (!response.ok || reply.success !== true) {
    throw new Error(
      `Artifacts simulator ${method} ${path}: ${
        JSON.stringify(reply.errors ?? reply).slice(0, 1000)
      }`,
    );
  }
  return reply.result;
}

/** Git in a folder; throws on failure. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { success, stdout, stderr } = await new Deno.Command("git", {
    args,
    cwd,
    env: {
      ...Deno.env.toObject(),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!success) {
    throw new Error(`git ${args.join(" ")}: ${decode(stderr)}`);
  }
  return decode(stdout);
}

async function gitTry(
  cwd: string,
  args: string[],
): Promise<{ success: boolean; out: string; err: string }> {
  const { success, stdout, stderr } = await new Deno.Command("git", {
    args,
    cwd,
    env: {
      ...Deno.env.toObject(),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { success, out: decode(stdout), err: decode(stderr) };
}

/** Files under these paths that contain a text. */
async function containing(text: string, paths: string[]): Promise<string[]> {
  const { stdout } = await new Deno.Command("grep", {
    args: ["-rlaF", "-e", text, ...paths],
  }).output();
  return decode(stdout).split("\n").filter(Boolean);
}

async function main(): Promise<void> {
  const unknown = Deno.args.filter((arg) => arg !== "--dry");
  if (unknown.length) {
    throw new Error(
      `Unknown option ${unknown.join(", ")}. Usage: deno task example [--dry]`,
    );
  }
  const dry = Deno.args.includes("--dry");
  if (!await portFree(PORT)) {
    throw new Error(`Port ${PORT} is already in use.`);
  }
  await requireFile(
    `${AGENTS}app/node_modules/cf/bin/cf`,
    `Run npm ci in ${AGENTS}app.`,
  );
  await requireFile(
    `${AGENTS}app/node_modules/@cloudflare/vite-plugin/package.json`,
    `Run npm ci in ${AGENTS}app.`,
  );
  await requireFile(
    `${AGENTS}app/src/index.ts`,
    `Expected the agents app source in ${AGENTS}app.`,
  );

  const dir = await Deno.realPath(
    await Deno.makeTempDir({
      prefix: "cloudflare-artifacts-example-",
    }),
  );
  await Deno.mkdir(`${dir}/tmp`);
  await Deno.mkdir(`${dir}/tmp-dev`);
  await Deno.mkdir(`${dir}/repo`);
  await Deno.mkdir(`${dir}/state`);

  const apiToken = crypto.randomUUID().replaceAll("-", "") +
    crypto.randomUUID().replaceAll("-", "");
  const agentToken = crypto.randomUUID() + crypto.randomUUID();
  secrets.push(apiToken, agentToken);

  const devEnv = Deno.env.toObject();
  for (
    const name of [
      "CLOUDFLARE_API_BASE_URL",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_EMAIL",
      "CLOUDFLARE_CONTAINER_REGISTRY",
    ]
  ) delete devEnv[name];
  Object.assign(devEnv, {
    API_TOKEN: apiToken,
    SWAMP_AGENTS_AGENT_TOKEN: agentToken,
    SIMULATOR_STATE: `${dir}/state`,
    CF_SEND_TELEMETRY: "false",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    TMPDIR: `${dir}/tmp-dev`,
  });

  const project = `${dir}/dev`;
  const server = new CfDev(project, `${dir}/dev.log`, devEnv);
  const swamp = new Swamp(`${dir}/repo`, {
    ...Deno.env.toObject(),
    SWAMP_NO_INBOX_NOTICE: "1",
    CLOUDFLARE_API_BASE_URL: API,
    TMPDIR: `${dir}/tmp`,
  });

  let workspace: string | undefined;
  let passed = false;
  const cleanupErrors: string[] = [];
  try {
    await prepareProject(project);

    console.log(
      "dev: Artifacts simulator and agents app in one cf dev session",
    );
    await server.start();
    await Promise.all([
      until("the Artifacts simulator", async () => {
        try {
          const response = await fetch(API);
          await response.body?.cancel();
          return response.status === 401;
        } catch {
          return false;
        }
      }),
      until("the agents app", async () => {
        try {
          const response = await fetch(`${APP}/v3/info`, {
            headers: { Authorization: `Bearer ${agentToken}` },
          });
          await response.body?.cancel();
          return response.status === 200;
        } catch {
          return false;
        }
      }),
    ]);
    check(true, "both Workers answer on 127.0.0.1");

    console.log("\nnamespace: both Artifacts bindings see the same local repo");
    const probeName = `probe-${crypto.randomUUID().slice(0, 8)}`;
    const created = await simulatorCall(
      apiToken,
      "POST",
      "/accounts/example/artifacts/namespaces/default/repos",
      { name: probeName, default_branch: "main" },
    );
    let shared = false;
    try {
      const response = await fetch(
        `${APP}/v3/probe-repo?name=${encodeURIComponent(probeName)}`,
        { headers: { Authorization: `Bearer ${agentToken}` } },
      );
      const body = parseJson(await response.text());
      shared = response.status === 200 && body.name === created.name &&
        body.remote === created.remote;
      check(
        shared,
        "the app's Artifacts binding sees the repo the simulator created",
        JSON.stringify({ status: response.status, body }),
      );
    } finally {
      await simulatorCall(
        apiToken,
        "DELETE",
        `/accounts/example/artifacts/namespaces/default/repos/${
          encodeURIComponent(probeName)
        }`,
      );
    }

    console.log("\nrepo: throwaway Swamp repository and behaviors");
    const init = await swamp.json(["repo", "init", "--tool", "none"]);
    workspace = init.workspace?.name;
    await swamp.json(["extension", "pull", "@swamp/cloudflare/artifacts"]);
    await swamp.json(["extension", "pull", "@swamp/git"]);
    await swamp.json(["extension", "source", "add", ROOT]);
    await swamp.json(["extension", "source", "add", AGENTS]);
    await swamp.json(["vault", "put", "default", "CF"], apiToken);
    await swamp.json(["vault", "put", "default", "AG"], agentToken);
    await swamp.json([
      "behavior",
      "create",
      "@swamp/cloudflare/artifacts/namespaces",
      "code",
      "--global-arg",
      "name=code",
      "--global-arg",
      "account_id=example",
      "--global-arg",
      "namespace=default",
      "--global-arg",
      'apiToken=${{ vault.get("default", "CF") }}',
    ]);
    await swamp.json([
      "behavior",
      "create",
      "@josh/cloudflare-agents/runner",
      "agent",
      "--global-arg",
      `url=${APP}`,
      "--global-arg",
      'token=${{ vault.get("default", "AG") }}',
    ]);
    const validation = await swamp.json([
      "workflow",
      "validate",
      WORKFLOW,
    ]);
    check(
      validation.passed === true,
      "the workflow validates",
      JSON.stringify(
        validation.validations?.filter((item: Json) => !item.passed),
      ),
    );

    console.log("\ncheckout: a dirty Git checkout");
    const checkout = `${dir}/checkout`;
    await Deno.mkdir(checkout);
    await git(checkout, ["init", "-q", "-b", "main"]);
    await Deno.writeTextFile(
      `${checkout}/greet.py`,
      'def greet(name):\n    return "hello " + name\n',
    );
    await Deno.writeTextFile(`${checkout}/README.md`, "# Demo\n");
    await Deno.writeTextFile(`${checkout}/.gitignore`, "secret.log\n");
    await git(checkout, ["add", "."]);
    await git(checkout, [
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.invalid",
      "commit",
      "-qm",
      "init",
    ]);
    await Deno.writeTextFile(
      `${checkout}/greet.py`,
      'def greet(name):\n    return "hi " + name\n',
    );
    await Deno.writeTextFile(`${checkout}/notes.txt`, "notes, untracked\n");
    await Deno.writeTextFile(`${checkout}/secret.log`, "nope\n");
    const before = await git(checkout, ["status", "--porcelain"]);
    check(
      before.length > 0,
      "the checkout has uncommitted, untracked, and ignored files",
    );

    if (dry) {
      console.log(
        "\ndry: stopped before the workflow's real Workers AI prompt",
      );
      check(true, "the shared namespace and local setup work");
      passed = true;
    } else {
      console.log("\nrun: the workflow with one real prompt");
      const runResult = await swamp.exec([
        "workflow",
        "run",
        WORKFLOW,
        "--input",
        "repo=demo",
        "--input",
        `path=${checkout}`,
        "--input",
        `prompt=${PROMPT}`,
      ]);
      const runText = runResult.out || runResult.err;
      const run = parseJson(runText);
      await Deno.writeTextFile(`${dir}/run.json`, runText);
      const steps = (run.jobs ?? []).flatMap((job: Json) =>
        (job.steps ?? []).map((step: Json) => ({
          name: step.name,
          status: step.status,
          error: step.error,
        }))
      );
      for (const step of steps) {
        console.log(
          `      ${step.name}: ${step.status}${
            step.error ? ` (${step.error})` : ""
          }`,
        );
      }
      check(
        run.status === "succeeded",
        "the workflow succeeded",
        JSON.stringify(
          steps.filter((step: Json) => step.status !== "succeeded"),
        ),
      );
      check(
        steps.map((step: Json) => step.name).join(" > ") ===
          "repo > send > agent > token-read > clone > diff > delete",
        "all steps ran in order",
      );

      console.log("\nresult: the agent's answer and the patch");
      const agentRun = await swamp.json([
        "data",
        "query",
        'behavior("agent") && name == "run-demo"',
        "--select",
        "content",
        "--single",
      ]);
      check(
        agentRun.exitCode === 0 && agentRun.status === "done",
        "the agent answered and pushed its work",
        JSON.stringify({
          exitCode: agentRun.exitCode,
          status: agentRun.status,
        }),
      );
      const patchResult = await swamp.json([
        "data",
        "query",
        'behavior("code-task-diff") && name == "diff"',
        "--select",
        "content",
        "--single",
      ]);
      const storedPatch = z.string().min(1).safeParse(patchResult.raw);
      check(storedPatch.success, "the patch is stored as Swamp data");
      console.log(
        `      patch bytes: ${
          storedPatch.success ? storedPatch.data.length : 0
        }`,
      );

      const afterRun = await git(checkout, ["status", "--porcelain"]);
      check(
        afterRun === before,
        "the checkout's git status is unchanged by the run",
        JSON.stringify({ before, after: afterRun }),
      );

      const rawPatch = z.string().min(1).safeParse(
        await swamp.json([
          "data",
          "query",
          'behavior("code-task-diff") && name == "diff"',
          "--select",
          "content.raw",
          "--single",
        ]),
      );
      check(rawPatch.success, "the patch is text");
      const patchPath = `${dir}/result.patch`;
      await Deno.writeTextFile(patchPath, rawPatch.data);
      const applyCheck = await gitTry(checkout, [
        "apply",
        "--check",
        patchPath,
      ]);
      check(
        applyCheck.success,
        "git apply --check accepts the patch",
        applyCheck.err,
      );

      console.log("\ntokens: where the minted tokens are");
      const tokenRecord = await swamp.json([
        "data",
        "query",
        'behavior("code") && name == "token-demo-read"',
        "--select",
        "content",
        "--single",
      ]);
      const match = String(tokenRecord.token).match(
        /^\$\{\{ *vault\.get\(['"]?([^'",]+)['"]?, *['"]?([^'")]+)['"]?\) *\}\}$/,
      );
      check(
        Boolean(match),
        "createToken's record holds only a vault reference",
      );
      const secret = await swamp.json([
        "vault",
        "read-secret",
        match![1],
        match![2],
      ]);
      const gitToken = String(secret.value);
      secrets.push(gitToken);
      check(gitToken.length >= 8, "the vault holds the read token");
      check(
        !JSON.stringify(agentRun).includes(gitToken) &&
          !JSON.stringify(tokenRecord).includes(gitToken),
        "the agent's run record and the token record do not hold the read token",
      );
      const scan = [
        `${dir}/repo`,
        checkout,
        `${dir}/state`,
        `${dir}/dev`,
        `${dir}/dev.log`,
        `${dir}/run.json`,
      ];
      for (
        const [label, token] of [
          ["API token", apiToken],
          ["agent token", agentToken],
          ["read token", gitToken],
        ]
      ) {
        const found = await containing(token, scan);
        check(
          !found.length,
          `no data, log, or app state contains the ${label}`,
          JSON.stringify(found.map((path) => path.replace(dir, "$TMP"))),
        );
      }
      passed = true;
    }
  } catch (error) {
    console.error(`\nFAILED ${
      redact(
        error instanceof Error ? error.message : String(error),
      )
    }`);
    try {
      const text = await Deno.readTextFile(`${dir}/dev.log`);
      const tail = text.slice(-3000);
      if (tail.trim()) console.error(`--- dev.log ---\n${redact(tail)}`);
    } catch {
      // The log was not made.
    }
  } finally {
    try {
      await server.stop();
    } catch (error) {
      cleanupErrors.push(String(error));
    }
    if (workspace) {
      try {
        await swamp.text(["workspace", "remove", workspace]);
      } catch (error) {
        cleanupErrors.push(`workspace remove: ${error}`);
      }
    }
    await sleep(200);
    if (!await portFree(PORT)) {
      cleanupErrors.push(`port ${PORT} is still in use`);
    }
    try {
      await Deno.remove(dir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        cleanupErrors.push(`temp dir: ${error}`);
      }
    }
  }
  if (cleanupErrors.length > 0) {
    console.error(`\nCleanup failed: ${cleanupErrors.join("; ")}`);
    passed = false;
  }
  if (passed) console.log("\nPASSED");
  Deno.exit(passed ? 0 : 1);
}

await main();
