// SPDX-License-Identifier: MIT
/** What the acceptance steps share: processes, repositories, and checks. @module */
import { writeApp } from "../extensions/behaviors/_lib/app_files.ts";
import type { Provider } from "../extensions/behaviors/_lib/schemas.ts";
import { git, GitServer } from "./git_server.ts";
import type { ModelServer } from "./model_server.ts";

export const APP_PORT = 8971;
export const PROXY_PORT = 8972;
export const APP = `http://127.0.0.1:${APP_PORT}`;
/** The same app, through the proxy that a step can stop requests in. */
export const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
export const ROOT = new URL("..", import.meta.url).pathname;
export const TOKEN = crypto.randomUUID() + crypto.randomUUID();
/** The Git server's token, which no file may have afterwards. */
export const GIT_TOKEN = `canary-${crypto.randomUUID()}`;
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

/** A process and all its descendants: `wrangler` leaves `workerd` behind. */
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

/** Keys of the two model providers, which no container may see. */
export const ANTHROPIC_KEY = `canary-${crypto.randomUUID()}`;
export const OPENAI_KEY = `canary-${crypto.randomUUID()}`;

/**
 * The app with one more route, which stops one agent's object as Cloudflare
 * does when it moves or updates it. The session's container keeps running.
 */
const CRASH = `
import app, { ClaudeAgent as Claude, CodexAgent as Codex } from "./index.ts";
export * from "./index.ts";
export class ClaudeAgent extends Claude {
  crash() { this.ctx.abort("crash"); }
}
export class CodexAgent extends Codex {
  crash() { this.ctx.abort("crash"); }
}
export default {
  async fetch(request, env) {
    const [, route, name, session] = new URL(request.url).pathname.split("/");
    if (route !== "crash") return app.fetch(request, env);
    await env[name].getByName(session).crash().catch(() => {});
    return Response.json({ crashed: true });
  },
};
`;

export interface DevOptions {
  /** Start Claude Code and Codex in containers, with this model. */
  model?: ModelServer;
}

/**
 * The app as a deployment would write it, in `wrangler dev`, with storage that
 * survives a restart.
 */
export class DevServer {
  #child?: Deno.ChildProcess;

  constructor(
    private readonly dir: string,
    private readonly options: DevOptions = {},
  ) {}

  /** Put the app and its secrets in place. */
  async prepare(): Promise<void> {
    const { model } = this.options;
    const secrets = {
      AGENT_TOKEN: TOKEN,
      ...(model && {
        ANTHROPIC_API_KEY: ANTHROPIC_KEY,
        OPENAI_API_KEY: OPENAI_KEY,
      }),
    };
    const app = `${this.dir}/app`;
    await Deno.mkdir(app);
    await writeApp(app, (path) => `${ROOT}${path}`, {
      workerName: "acceptance-agents",
      owner: "acceptance",
      secrets: Object.keys(secrets),
      containers: model !== undefined,
      vars: {
        ALLOW_LOCAL_REMOTES: "true",
        ...(model && {
          CONTAINER_PROVIDERS: "claude,codex",
          ANTHROPIC_BASE_URL: model.url,
          OPENAI_BASE_URL: model.url,
        }),
      },
    });
    if (model) {
      await Deno.writeTextFile(`${app}/src/crash.ts`, CRASH);
      const config = JSON.parse(
        await Deno.readTextFile(`${app}/wrangler.json`),
      );
      config.main = "src/crash.ts";
      await Deno.writeTextFile(`${app}/wrangler.json`, JSON.stringify(config));
    }
    await Deno.symlink(`${ROOT}app/node_modules`, `${app}/node_modules`);
    const lines = Object.entries(secrets)
      .map(([name, value]) => `${name}=${value}\n`);
    await Deno.writeTextFile(`${this.dir}/env`, lines.join(""), {
      mode: 0o600,
    });
  }

  async start(): Promise<void> {
    const log = await Deno.open(`${this.dir}/dev.log`, {
      append: true,
      create: true,
    });
    this.#child = new Deno.Command("node", {
      cwd: `${this.dir}/app`,
      args: [
        "node_modules/wrangler/bin/wrangler.js",
        "dev",
        "--ip=127.0.0.1",
        `--port=${APP_PORT}`,
        `--persist-to=${this.dir}/state`,
        `--env-file=${this.dir}/env`,
        "--show-interactive-dev-session=false",
      ],
      // Killed, it leaves its temporary files: keep them where they go away.
      env: {
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: `${this.dir}/wrangler-logs`,
        TMPDIR: this.dir,
      },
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
      "wrangler dev",
      async () =>
        (await app("/v3/info").catch(() => undefined))?.status === 200
          ? true
          : undefined,
      // The first start builds the image.
      this.options.model ? 900_000 : 120_000,
    );
  }

  /** Kill everything at once, as a crash would. */
  async kill(): Promise<void> {
    if (this.#child) await killTree(this.#child);
    this.#child = undefined;
    const alive = await app("/v3/info").then(() => true, () => false);
    if (alive) throw new Error("The dev server survived being killed.");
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
  readonly #agents = new Set<Provider>();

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

  /** Add a behavior for one more agent, under the agent's name. */
  async agent(provider: Provider): Promise<void> {
    if (this.#agents.has(provider)) return;
    this.#agents.add(provider);
    await this.swamp([
      ...["behavior", "create", "@josh/cloudflare-agents/runner", provider],
      ...["--global-arg", `url=${PROXY}`],
      ...["--global-arg", `provider=${provider}`],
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
  codeRemote: string;
  codeToken: string;
  codeCommit: string;
  codeBranch: string;
};

/** A checkout with work that was never committed, and its snapshot. */
export class Checkout {
  private constructor(
    private readonly dir: string,
    readonly remote: string,
    readonly commit: string,
  ) {}

  /** Takes the snapshot with plain Git and pushes it to the server. */
  static async create(dir: string, server: GitServer): Promise<Checkout> {
    await Deno.mkdir(dir);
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
    const checkout = new Checkout(dir, server.empty(), snapshot);
    await checkout.#remote("push", `${snapshot}:refs/heads/snapshot`);
    return checkout;
  }

  /** The inputs of a run on this snapshot. */
  inputs(branch: string): CheckoutInputs {
    return {
      codeRemote: this.remote,
      codeToken: GIT_TOKEN,
      codeCommit: this.commit,
      codeBranch: branch,
    };
  }

  /** Fetch a result branch; returns its commits and its diff. */
  async fetch(branch: string): Promise<{ commits: string[]; diff: string }> {
    await this.#remote("fetch", `${branch}:${branch}`);
    const range = `${this.commit}..${branch}`;
    return {
      commits: git(this.dir, "rev-list", range).split("\n").filter(Boolean),
      diff: git(this.dir, "diff", range),
    };
  }

  /** Not with `git`, which would stop the server in this same process. */
  async #remote(command: string, refs: string): Promise<void> {
    const basic = btoa(`x-access-token:${GIT_TOKEN}`);
    const { success, stderr } = await new Deno.Command("git", {
      args: [command, "--quiet", this.remote, refs],
      cwd: this.dir,
      env: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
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
export const sessionPath = (id: string, provider: Provider = "pi") =>
  `/v3/agents/${provider}-agent/${id}`;
/** What the app says about an operation: its status, or an error code. */
export async function statusOf(
  id: string,
  provider?: Provider,
): Promise<string> {
  const { body } = await app(`${sessionPath(id, provider)}/operations/${id}`);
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

/** Wait until an operation on code has come to a phase. */
export async function untilPhase(
  id: string,
  phase: string,
  provider?: Provider,
): Promise<void> {
  await until(`${id} to be ${phase}`, async () => {
    const { body } = await app(`${sessionPath(id, provider)}/operations/${id}`);
    const { status, code } = body.operation ?? {};
    if (status && status !== "running") {
      throw new Error(`It ended before it was ${phase}: ${status}`);
    }
    return code?.phase === phase ? true : undefined;
  });
}

export interface World {
  dir: string;
  git: GitServer;
  dev: DevServer;
  proxy: Proxy;
  repo: Repo;
  /** Only in a run with containers. */
  model?: ModelServer;
}

/** A title and what it does, by name. */
export type Steps = Record<
  string,
  [title: string, run: (world: World) => Promise<void>]
>;
