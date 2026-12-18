// SPDX-License-Identifier: MIT
/** What the acceptance steps share: processes, repositories, and checks. @module */
import { writeApp } from "../extensions/behaviors/_lib/app_files.ts";
import { git } from "./git_server.ts";

export const APP_PORT = 8971;
export const PROXY_PORT = 8972;
export const APP = `http://127.0.0.1:${APP_PORT}`;
/** The same app, through the proxy that a step can stop requests in. */
export const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
export const ROOT = new URL("..", import.meta.url).pathname;
export const TOKEN = crypto.randomUUID() + crypto.randomUUID();
export const LONG_PROMPT =
  "Write the numbers from 1 to 150 in words, one per line. Nothing else.";

/** JSON whose shape the checks below decide. */
// deno-lint-ignore no-explicit-any
export type Json = any;

export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));

export function check(ok: boolean, what: string, detail: Json = ""): void {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(detail)}`);
  console.log(`  ok  ${what}`);
}

/** Poll until `probe` returns something. */
export async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await probe();
    if (found !== undefined) return found;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** A process and all its descendants: `cf dev` leaves Vite and `workerd` behind. */
export async function tree(root: number): Promise<number[]> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-axo", "pid=,ppid="],
  }).output();
  const rows = new TextDecoder().decode(stdout).trim().split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = [root];
  for (const pid of found) {
    found.push(...rows.filter(([, ppid]) => ppid === pid).map(([id]) => id));
  }
  return found;
}

export async function killTree(child: Deno.ChildProcess): Promise<void> {
  for (const pid of await tree(child.pid)) {
    try {
      Deno.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await child.status;
}

interface RepoInfo {
  name: string;
  remote: string;
  token: string;
}

/** Creates repos and tokens in the app's local Artifacts namespace. */
export class ArtifactsHelper {
  async create(name: string): Promise<RepoInfo> {
    const response = await fetch(`${APP}/_/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) throw new Error(await response.text());
    return await response.json() as RepoInfo;
  }

  async token(
    repo: string,
    scope: "read" | "write",
    ttl = 600,
  ): Promise<{ remote: string; token: string }> {
    const response = await fetch(`${APP}/_/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo, scope, ttl }),
    });
    if (!response.ok) throw new Error(await response.text());
    return await response.json() as { remote: string; token: string };
  }
}

/** The test-only helper is the entry Worker; the app runs beside it. */
const ACCEPTANCE_CONFIG = `// SPDX-License-Identifier: MIT
import { bindings, defineConfig, defineContainer } from "cf/config";

const container = defineContainer({
  name: "acceptance-agents-piagent",
  schedulingPolicy: "durable-object",
  images: { app: { dockerfile: "./container/Dockerfile" } },
  observability: { logs: { enabled: true } },
});

export default defineConfig({
  worker: {
    name: "acceptance-helper",
    compatibilityDate: "2026-12-10",
    compatibilityFlags: ["nodejs_compat", "experimental"],
    entrypoint: "helper/acceptance_helper.ts",
    env: {
      ARTIFACTS: bindings.artifacts({
        namespace: "default",
        dev: { remote: false },
      }),
      APP: bindings.worker({ worker: "acceptance-agents" }),
    },
  },
  containers: [container],
});
`;

/** The app as an auxiliary Worker, with the scripted model as its entrypoint. */
const ACCEPTANCE_VITE_CONFIG = `// SPDX-License-Identifier: MIT
import { bindings } from "cf/config";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const agentToken = process.env.SWAMP_AGENTS_AGENT_TOKEN ?? "";

export default defineConfig({
  plugins: [
    cloudflare({
      auxiliaryWorkers: [
        {
          config: {
            name: "acceptance-agents",
            compatibilityDate: "2026-12-10",
            compatibilityFlags: ["nodejs_compat", "experimental"],
            entrypoint: "src/acceptance_model.ts",
            workersDev: true,
            previewUrls: false,
            exports: {
              PiAgent: {
                type: "durable-object",
                storage: "sqlite",
                container: "acceptance-agents-piagent",
              },
            },
            env: {
              PI_MODEL: bindings.text("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
              AGENT_TOKEN: bindings.text(agentToken),
              ARTIFACTS: bindings.artifacts({
                namespace: "default",
                dev: { remote: false },
              }),
              SWAMP_DEPLOYMENT: bindings.text(
                "@josh/cloudflare-agents:acceptance",
              ),
              VERSION: bindings.versionMetadata(),
              LOADER: bindings.workerLoader(),
              PiAgent: bindings.durableObject({
                worker: "acceptance-agents",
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

/**
 * The app as a deployment would write it, in `cf dev`, with storage that
 * survives a restart, plus a test-only Worker that shares its Artifacts
 * namespace and passes the app's own requests through.
 */
export class DevServer {
  #child?: Deno.ChildProcess;
  #dockerBefore?: { containers: Set<string>; images: Set<string> };
  #snapshotted = false;

  constructor(private readonly dir: string) {}

  async #snapshotDocker(): Promise<void> {
    if (this.#snapshotted) return;
    this.#snapshotted = true;
    try {
      this.#dockerBefore = {
        containers: await dockerContainers(),
        images: await dockerImages(),
      };
    } catch {
      this.#dockerBefore = undefined;
    }
  }

  /** Put the app in place. */
  async prepare(): Promise<void> {
    const app = `${this.dir}/app`;
    await Deno.mkdir(app);
    await writeApp(app, (path) => `${ROOT}${path}`);
    await Deno.copyFile(
      `${ROOT}scripts/acceptance_model.txt`,
      `${app}/src/acceptance_model.ts`,
    );
    await Deno.mkdir(`${app}/helper`);
    await Deno.copyFile(
      `${ROOT}scripts/acceptance_helper.ts`,
      `${app}/helper/acceptance_helper.ts`,
    );
    // The scripted model replaces Workers AI, so no model is billed.
    await Deno.writeTextFile(`${app}/cloudflare.config.ts`, ACCEPTANCE_CONFIG);
    await Deno.writeTextFile(`${app}/vite.config.ts`, ACCEPTANCE_VITE_CONFIG);
    await Deno.symlink(`${ROOT}app/node_modules`, `${app}/node_modules`);
  }

  async start(): Promise<void> {
    await this.#snapshotDocker();
    const log = await Deno.open(`${this.dir}/dev.log`, {
      append: true,
      create: true,
    });
    const env = Deno.env.toObject();
    for (
      const name of [
        "CLOUDFLARE_API_BASE_URL",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_KEY",
        "CLOUDFLARE_EMAIL",
        "CLOUDFLARE_CONTAINER_REGISTRY",
      ]
    ) delete env[name];
    Object.assign(env, {
      SWAMP_AGENTS_AGENT_TOKEN: TOKEN,
      CF_SEND_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
      NO_COLOR: "1",
      TMPDIR: this.dir,
    });
    this.#child = new Deno.Command("npx", {
      cwd: `${this.dir}/app`,
      args: [
        "cf",
        "dev",
        "--port",
        `${APP_PORT}`,
        "--host",
        "127.0.0.1",
      ],
      env,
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
    await until(
      "cf dev",
      async () =>
        (await app("/v3/info").catch(() => undefined))?.status === 200
          ? true
          : undefined,
      120_000,
    );
  }

  /** Kill everything at once, as a crash would. */
  async kill(): Promise<void> {
    if (this.#child) await killTree(this.#child);
    this.#child = undefined;
    const alive = await app("/v3/info").then(() => true, () => false);
    if (alive) throw new Error("The dev server survived being killed.");
  }

  /** Remove local containers and image tags this run created. */
  async clean(): Promise<void> {
    const before = this.#dockerBefore;
    if (!before) return;
    try {
      const now = await dockerContainers("acceptance-agents");
      for (const id of now) {
        if (before.containers.has(id)) continue;
        try {
          await new Deno.Command("docker", { args: ["rm", "-f", id] })
            .output();
        } catch {
          // Cleanup is best effort.
        }
      }
    } catch {
      // Cleanup is best effort.
    }
    try {
      const now = await dockerImages();
      for (const tag of now) {
        if (before.images.has(tag)) continue;
        if (!tag.startsWith("cloudflare-dev/piagent-app-")) continue;
        await new Deno.Command("docker", { args: ["image", "rm", tag] })
          .output();
      }
    } catch {
      // Cleanup is best effort.
    }
  }
}

/** Ask the app directly, past the proxy. */
export async function app(
  path: string,
  token = TOKEN,
): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${APP}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: response.status, body: await response.json() };
}

export type Hook = (method: string, path: string) => Promise<void> | void;

/** Sits between Swamp and the app, so a step can act on a request. */
export class Proxy {
  /** Runs before a request is passed on; it may never return. */
  hook: Hook = () => {};
  readonly #server = Deno.serve(
    { hostname: "127.0.0.1", port: PROXY_PORT, onListen: () => {} },
    async ({ url, method, headers, body }) => {
      const { pathname, search } = new URL(url);
      await this.hook(method, pathname);
      try {
        return await fetch(`${APP}${pathname}${search}`, {
          method,
          headers,
          body,
        });
      } catch {
        return new Response("The app is down", { status: 502 });
      }
    },
  );

  /** Resolves to the session of the next request with this method. */
  seeNext(method: string, hold = false): Promise<string> {
    const { promise, resolve } = Promise.withResolvers<string>();
    this.hook = (received, path) => {
      if (received !== method) return;
      this.hook = () => {};
      resolve(path.split("/")[4]);
      if (hold) return new Promise(() => {});
    };
    return promise;
  }

  /** The same, but the request is never passed on. */
  holdNext(method: string): Promise<string> {
    return this.seeNext(method, true);
  }

  close(): Promise<void> {
    // Held requests never finish, so do not wait for them.
    void this.#server.shutdown();
    return Promise.resolve();
  }
}

/** A throwaway Swamp repository with one runner behavior, `agent`. */
export class Repo {
  #workspace?: string;

  constructor(
    readonly dir: string,
    private readonly env: Record<string, string> = {},
  ) {}

  spawn(args: string[], stdin?: string): Deno.ChildProcess {
    const child = new Deno.Command("swamp", {
      args: [...args, "--json"],
      cwd: this.dir,
      env: { SWAMP_NO_INBOX_NOTICE: "1", ...this.env },
      stdin: stdin === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    if (stdin !== undefined) {
      const writer = child.stdin.getWriter();
      writer.write(new TextEncoder().encode(stdin)).then(() => writer.close());
    }
    return child;
  }

  /** Run `swamp`, and return what it printed. */
  async text(args: string[], stdin?: string): Promise<string> {
    const { success, stdout, stderr } = await this.spawn(args, stdin).output();
    const [out, err] = [stdout, stderr].map((bytes) =>
      new TextDecoder().decode(bytes)
    );
    if (!success) {
      throw new Error(`swamp ${args.slice(0, 4).join(" ")}: ${out}${err}`);
    }
    return out;
  }

  async swamp(args: string[], stdin?: string): Promise<Json> {
    return JSON.parse(await this.text(args, stdin));
  }

  async init(): Promise<void> {
    const { workspace } = await this.swamp(["repo", "init", "--tool", "none"]);
    this.#workspace = workspace?.registered ? workspace.name : undefined;
    await this.swamp(["vault", "put", "default", "AGENT_TOKEN"], TOKEN);
  }

  /** A repository that uses this checkout of the extension. */
  async create(): Promise<void> {
    await this.init();
    await this.swamp(["extension", "source", "add", ROOT]);
    await this.swamp([
      ...["behavior", "create", "@josh/cloudflare-agents/runner", "agent"],
      ...["--global-arg", `url=${PROXY}`],
      ...["--global-arg", 'token=${{ vault.get("default", "AGENT_TOKEN") }}'],
    ]);
  }

  method(
    name: string,
    inputs: Record<string, string>,
    behavior = "agent",
  ): string[] {
    return [
      ...["behavior", "run", behavior, name],
      ...Object.entries(inputs).flatMap(([k, v]) => ["--input", `${k}=${v}`]),
    ];
  }

  /** Run a method to its end in a new process; returns what it stored. */
  async run(
    name: string,
    inputs: Record<string, string> = {},
    behavior = "agent",
  ): Promise<Json> {
    const { dataArtifacts } = await this.swamp(
      this.method(name, inputs, behavior),
    );
    return dataArtifacts.at(-1).attributes;
  }

  async stored(name: string, behavior = "agent"): Promise<Json> {
    const predicate = `behavior("${behavior}") && name == "${name}"`;
    const { results } = await this.swamp(
      ["data", "query", predicate, "--select", "content"],
    );
    return results[0];
  }

  /** Swamp lists every new repository; take this one off again. */
  async forget(): Promise<void> {
    if (this.#workspace) {
      await this.swamp(["workspace", "remove", this.#workspace]);
    }
  }
}

/** The inputs of a run on a checkout's snapshot. */
export type CheckoutInputs = {
  codeRepo: string;
  codeCommit: string;
  codeBranch: string;
};

let checkouts = 0;

/** A checkout with work that was never committed, and its snapshot. */
export class Checkout {
  private constructor(
    private readonly dir: string,
    readonly repo: string,
    readonly remote: string,
    readonly commit: string,
    private readonly helper: ArtifactsHelper,
  ) {}

  /** Takes the snapshot with plain Git and pushes it to the local Artifacts repo. */
  static async create(
    dir: string,
    helper: ArtifactsHelper,
  ): Promise<Checkout> {
    await Deno.mkdir(dir);
    const name = `code-${++checkouts}-${crypto.randomUUID().slice(0, 8)}`;
    const created = await helper.create(name);
    git(dir, "init", "--quiet", "-b", "main");
    await Deno.writeTextFile(`${dir}/greeting.txt`, "hello world\n");
    await Deno.writeTextFile(`${dir}/LICENSE`, "Do what you like.\n");
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "-m", "first");
    // An edit and a new file, neither of them committed.
    const edited = "hello world\nhow are you\n";
    await Deno.writeTextFile(`${dir}/greeting.txt`, edited);
    await Deno.writeTextFile(`${dir}/draft.txt`, "a draft\n");

    git(dir, "add", "--all");
    const tree = git(dir, "write-tree");
    git(dir, "reset", "--quiet");
    const snapshot = git(
      dir,
      ...["commit-tree", "-p", "HEAD", "-m", "snapshot", tree],
    );
    const checkout = new Checkout(
      dir,
      created.name,
      created.remote,
      snapshot,
      helper,
    );
    const { token } = await helper.token(name, "write");
    await checkout.#remote("push", `${snapshot}:refs/heads/snapshot`, token);
    return checkout;
  }

  /** The inputs of a run on this snapshot. */
  inputs(branch: string): CheckoutInputs {
    return {
      codeRepo: this.repo,
      codeCommit: this.commit,
      codeBranch: branch,
    };
  }

  /** Fetch a result branch; returns its commits and its diff. */
  async fetch(branch: string): Promise<{ commits: string[]; diff: string }> {
    const { token } = await this.helper.token(this.repo, "read");
    await this.#remote("fetch", `${branch}:${branch}`, token);
    const range = `${this.commit}..${branch}`;
    return {
      commits: git(this.dir, "rev-list", range).split("\n").filter(Boolean),
      diff: git(this.dir, "diff", range),
    };
  }

  /** A file in a branch already fetched. */
  show(branch: string, path: string): string {
    return git(this.dir, "show", `${branch}:${path}`);
  }

  /** Names of the branches on the remote. */
  async branches(): Promise<string[]> {
    const { token } = await this.helper.token(this.repo, "read");
    const { success, stdout, stderr } = await new Deno.Command("git", {
      args: ["ls-remote", "--heads", this.remote],
      cwd: this.dir,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
      },
    }).output();
    if (!success) {
      throw new Error(`git ls-remote: ${new TextDecoder().decode(stderr)}`);
    }
    return new TextDecoder().decode(stdout).split("\n").flatMap((line) => {
      const ref = line.split("\t")[1]?.trim();
      return ref?.startsWith("refs/heads/")
        ? [ref.slice("refs/heads/".length)]
        : [];
    });
  }

  /** Not with the Git server in this process: Artifacts is a real remote. */
  async #remote(command: string, refs: string, token: string): Promise<void> {
    const { success, stderr } = await new Deno.Command("git", {
      args: [command, "--quiet", this.remote, refs],
      cwd: this.dir,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
      },
    }).output();
    if (!success) {
      throw new Error(`git ${command}: ${new TextDecoder().decode(stderr)}`);
    }
  }
}

export const CODE_TASK =
  "In greeting.txt, replace the word hello with goodbye and leave the rest as it is. Also create the file notes/done.md with the single line: done";

/** Check that a diff holds the changes of `CODE_TASK`, and nothing else. */
export function checkDiff(diff: string): void {
  console.log(diff.replace(/^/gm, "      "));
  const changes = diff.split("\n")
    .filter((line) => /^[+-]/.test(line));
  const expected = [
    "--- a/greeting.txt",
    "+++ b/greeting.txt",
    "-hello world",
    "+goodbye world",
    "--- /dev/null",
    "+++ b/notes/done.md",
    "+done",
  ];
  check(
    JSON.stringify(changes) === JSON.stringify(expected),
    "the diff has exactly the changes that were asked for",
    changes,
  );
}

/** The runner gives each operation a session with the operation's own id. */
export const sessionPath = (id: string) => `/v3/agents/pi-agent/${id}`;
/** What the app says about an operation: its status, or an error code. */
export async function statusOf(id: string): Promise<string> {
  const { body } = await app(`${sessionPath(id)}/operations/${id}`);
  return body.operation?.status ?? body.error.code;
}

/** Show the transcript and check that one prompt got one answer. */
export async function checkOneAnswer(id: string): Promise<void> {
  const { body } = await app(`${sessionPath(id)}/transcript`);
  for (const { role, operationId, stopReason, text } of body.messages) {
    const label = role === "user"
      ? `operation ${operationId}`
      : `stopReason ${stopReason}`;
    const start = JSON.stringify(text.slice(0, 48));
    console.log(`      ${role} (${label}) ${text.length} chars: ${start}`);
  }
  const prompts = body.messages.filter((item: Json) => item.role === "user");
  const answers = body.messages
    .filter((item: Json) => item.stopReason === "stop");
  check(
    prompts.length === 1 && answers.length === 1 &&
      prompts[0].operationId === id,
    "the transcript has the prompt once and one finished answer",
    body.messages.length,
  );
}

/** Text of a session's tool results, oldest first. */
export async function toolResults(id: string): Promise<string[]> {
  const { body } = await app(`${sessionPath(id)}/transcript`);
  return body.messages.filter((item: Json) => item.role === "toolResult")
    .map((item: Json) => String(item.text));
}

/** Every Docker container that matches `match`, running or stopped. */
export async function dockerContainers(
  match = "",
): Promise<Set<string>> {
  const { success, stdout, stderr } = await new Deno.Command("docker", {
    args: ["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"],
  }).output();
  if (!success) {
    throw new Error(`docker ps: ${new TextDecoder().decode(stderr)}`);
  }
  return new Set(
    new TextDecoder().decode(stdout).split("\n").flatMap((line) => {
      const [id, name = ""] = line.split("\t");
      return id && name.includes(match) ? [id] : [];
    }),
  );
}

/** Every Docker image tag on this machine. */
export async function dockerImages(): Promise<Set<string>> {
  const { success, stdout, stderr } = await new Deno.Command("docker", {
    args: ["images", "--format", "{{.Repository}}:{{.Tag}}"],
  }).output();
  if (!success) {
    throw new Error(`docker images: ${new TextDecoder().decode(stderr)}`);
  }
  return new Set(
    new TextDecoder().decode(stdout).split("\n").filter((tag) => tag !== ""),
  );
}

/** Wait until an operation on code has come to a phase. */
export async function untilPhase(
  id: string,
  phase: string,
): Promise<void> {
  await until(`${id} to be ${phase}`, async () => {
    const { body } = await app(`${sessionPath(id)}/operations/${id}`);
    const { status, code } = body.operation ?? {};
    if (status && status !== "running") {
      throw new Error(`It ended before it was ${phase}: ${status}`);
    }
    return code?.phase === phase ? true : undefined;
  });
}

export interface World {
  dir: string;
  artifacts: ArtifactsHelper;
  dev: DevServer;
  proxy: Proxy;
  repo: Repo;
}

/** A title and what it does, by name. */
export type Steps = Record<
  string,
  [title: string, run: (world: World) => Promise<void>]
>;
