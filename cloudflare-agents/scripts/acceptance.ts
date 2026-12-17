// SPDX-License-Identifier: MIT
/**
 * Proves the extension against the real app, the real model, and the real
 * `swamp` command, with processes killed at the worst moments.
 *
 *   deno task acceptance          # every step
 *   deno task acceptance kill     # only the steps named
 *
 * It needs `npm ci` in `app/`, a Wrangler login with Workers AI, and a signed-in
 * `swamp`. The app runs in `wrangler dev`: nothing is deployed, but each prompt
 * is billed as Workers AI usage. A full run sends five small prompts.
 *
 * @module
 */
import { PROTOCOL_VERSION } from "../extensions/behaviors/_lib/schemas.ts";

const APP_PORT = 8971;
const PROXY_PORT = 8972;
const APP = `http://127.0.0.1:${APP_PORT}`;
const ROOT = new URL("..", import.meta.url).pathname;
const TOKEN = crypto.randomUUID() + crypto.randomUUID();
const LONG_PROMPT =
  "Write the numbers from 1 to 150 in words, one per line. Nothing else.";

/** JSON whose shape the checks below decide. */
// deno-lint-ignore no-explicit-any
type Json = any;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function check(ok: boolean, what: string, detail: Json = ""): void {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(detail)}`);
  console.log(`  ok  ${what}`);
}

/** Poll until `probe` returns something. */
async function until<T>(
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
async function tree(root: number): Promise<number[]> {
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

/** `wrangler dev`, with storage that survives a restart. */
class DevServer {
  #child?: Deno.ChildProcess;

  constructor(private readonly dir: string) {}

  async start(): Promise<void> {
    const log = await Deno.open(`${this.dir}/dev.log`, {
      append: true,
      create: true,
    });
    this.#child = new Deno.Command("node", {
      cwd: `${ROOT}app`,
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
      env: { WRANGLER_SEND_METRICS: "false", TMPDIR: this.dir },
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    this.#child.stdout.pipeTo(log.writable).catch(() => {});
    await until(
      "wrangler dev",
      async () =>
        (await app("/v1/info").catch(() => undefined))?.status === 200
          ? true
          : undefined,
      120_000,
    );
  }

  /** Kill everything at once, as a crash would. */
  async kill(): Promise<void> {
    if (this.#child) await killTree(this.#child);
    this.#child = undefined;
    const alive = await app("/v1/info").then(() => true, () => false);
    if (alive) throw new Error("The dev server survived being killed.");
  }
}

/** Ask the app directly, past the proxy. */
async function app(
  path: string,
  token = TOKEN,
): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${APP}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: response.status, body: await response.json() };
}

type Hook = (method: string, path: string) => Promise<void> | void;

/** Sits between Swamp and the app, so a step can act on a request. */
class Proxy {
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
class Repo {
  #workspace?: string;

  constructor(readonly dir: string) {}

  spawn(args: string[], stdin?: string): Deno.ChildProcess {
    const child = new Deno.Command("swamp", {
      args: [...args, "--json"],
      cwd: this.dir,
      env: { SWAMP_NO_INBOX_NOTICE: "1" },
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

  async swamp(args: string[], stdin?: string): Promise<Json> {
    const { success, stdout, stderr } = await this.spawn(args, stdin).output();
    const [out, err] = [stdout, stderr].map((bytes) =>
      new TextDecoder().decode(bytes)
    );
    if (!success) {
      throw new Error(`swamp ${args.slice(0, 4).join(" ")}: ${out}${err}`);
    }
    return JSON.parse(out);
  }

  async create(): Promise<void> {
    const { workspace } = await this.swamp(["repo", "init", "--tool", "none"]);
    this.#workspace = workspace?.registered ? workspace.name : undefined;
    await this.swamp(["extension", "source", "add", ROOT]);
    await this.swamp(["vault", "put", "default", "AGENT_TOKEN"], TOKEN);
    await this.swamp([
      ...["behavior", "create", "@josh/cloudflare-agents/runner", "agent"],
      ...["--global-arg", `url=http://127.0.0.1:${PROXY_PORT}`],
      ...["--global-arg", 'token=${{ vault.get("default", "AGENT_TOKEN") }}'],
    ]);
  }

  method(name: string, inputs: Record<string, string>): string[] {
    return [
      ...["behavior", "run", "agent", name],
      ...Object.entries(inputs).flatMap(([k, v]) => ["--input", `${k}=${v}`]),
    ];
  }

  /** Run a method to its end in a new process; returns what it stored. */
  async run(name: string, inputs: Record<string, string>): Promise<Json> {
    const { dataArtifacts } = await this.swamp(this.method(name, inputs));
    return dataArtifacts.at(-1).attributes;
  }

  async stored(name: string): Promise<Json> {
    const predicate = `behavior("agent") && name == "${name}"`;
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

/** The runner gives each operation a session with the operation's own id. */
const sessionPath = (id: string) => `/v1/agents/pi-agent/${id}`;
/** What the app says about an operation: its status, or an error code. */
async function statusOf(id: string): Promise<string> {
  const { body } = await app(`${sessionPath(id)}/operations/${id}`);
  return body.operation?.status ?? body.error.code;
}

/** Show the transcript and check that one prompt got one answer. */
async function checkOneAnswer(id: string): Promise<void> {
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

/** The status line of a WebSocket upgrade, which `fetch` cannot send. */
async function upgrade(token: string): Promise<string> {
  using connection = await Deno.connect({
    hostname: "127.0.0.1",
    port: APP_PORT,
  });
  const lines = [
    "GET /v1/agents/pi-agent/acceptance HTTP/1.1",
    `Host: 127.0.0.1:${APP_PORT}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...(token ? [`Authorization: Bearer ${token}`] : []),
  ];
  await connection.write(
    new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n"),
  );
  const buffer = new Uint8Array(4_096);
  const size = await connection.read(buffer) ?? 0;
  return new TextDecoder().decode(buffer.subarray(0, size)).split("\r\n")[0];
}

interface World {
  dev: DevServer;
  proxy: Proxy;
  repo: Repo;
}

const steps = {
  auth: ["Wrong and missing tokens get 401", async () => {
    for (const [name, token] of [["missing", ""], ["wrong", "x".repeat(72)]]) {
      for (const path of ["/v1/info", "/v1/agents/pi-agent/s/transcript"]) {
        const { status, body } = await app(path, token);
        check(status === 401, `${name} token on GET ${path}: 401`, body);
      }
      const line = await upgrade(token);
      check(line.includes(" 401 "), `${name} token on an upgrade: 401`, line);
    }
    const line = await upgrade(TOKEN);
    check(!line.includes(" 401 "), `the right token passes: ${line}`);
  }],

  run: ["run returns the answer", async ({ repo }) => {
    const result = await repo.run("run", {
      name: "sum",
      prompt: "What is 17*23? Reply with the number only.",
    });
    console.log(`      ${JSON.stringify(result)}`);
    check(result.output.trim() === "391", "the answer is right", result);
    check(result.exitCode === 0, "exitCode is 0");
    check(result.usage?.outputTokens > 0, "usage is reported", result.usage);
  }],

  kill: [
    "kill -9 after the app accepted the prompt",
    async ({ repo, proxy }) => {
      const polled = proxy.holdNext("GET");
      const child = repo.spawn(
        repo.method("run", { name: "killed", prompt: LONG_PROMPT }),
      );
      const id = await polled;
      const status = await statusOf(id);
      await killTree(child);
      check(status === "running", "the model had not answered yet", status);
      const record = await repo.stored("operation-killed");
      console.log(`      Swamp's own record: ${record?.status ?? "lost"}`);

      const result = await repo.run("wait", { name: "killed" });
      check(
        result.exitCode === 0 && /hundred/i.test(result.output),
        "wait in a new process returns the result",
        result,
      );
      check(result.operationId === id, "it is the same operation");
      await checkOneAnswer(id);
    },
  ],

  unsent: [
    "kill -9 between recording and sending",
    async ({ repo, proxy }) => {
      const posted = proxy.holdNext("POST");
      const prompt = { name: "unsent", prompt: "Reply with: pear" };
      const child = repo.spawn(repo.method("run", prompt));
      const id = await posted;
      await killTree(child);
      const status = await statusOf(id);
      check(status === "operation_not_found", "the app never got it", status);
      const record = await repo.stored("operation-unsent");
      console.log(`      Swamp's own record: ${record?.status ?? "lost"}`);

      const result =
        await (record
          ? repo.run("wait", { name: "unsent" })
          : repo.run("run", prompt));
      check(/pear/i.test(result.output), "a new process finishes it", result);
      check(result.operationId === id, "it is the same operation");
      await checkOneAnswer(id);
    },
  ],

  restart: [
    "The dev server dies while Swamp waits",
    async ({ repo, dev, proxy }) => {
      const polled = proxy.seeNext("GET");
      const child = repo.spawn(
        repo.method("run", { name: "restart", prompt: LONG_PROMPT }),
      );
      const done = child.output();
      const id = await polled;
      const status = await statusOf(id);
      await dev.kill();
      check(
        status === "running",
        "it was running when the server died",
        status,
      );
      await sleep(3_000);
      await dev.start();
      const { success, stdout } = await done;
      const { dataArtifacts } = JSON.parse(new TextDecoder().decode(stdout));
      const result = dataArtifacts.at(-1).attributes;
      check(
        success && /hundred/i.test(result.output),
        "the same run still returns the result",
        result,
      );
      await checkOneAnswer(id);
    },
  ],

  alarm: [
    "The dev server dies and nobody asks for the result",
    async ({ repo, dev }) => {
      const { operationId: id } = await repo.run("submit", {
        name: "alarm",
        prompt: LONG_PROMPT,
      });
      const status = await statusOf(id);
      await dev.kill();
      check(
        status === "running",
        "it was running when the server died",
        status,
      );
      await dev.start();
      // The object's own alarm must restart the run: send it nothing.
      await sleep(75_000);
      const after = await statusOf(id);
      check(after === "done", "it finished without any request", after);
      const result = await repo.run("wait", { name: "alarm" });
      check(result.exitCode === 0, "wait collects it");
      await checkOneAnswer(id);
    },
  ],
} satisfies Record<string, [string, (world: World) => Promise<void>]>;

/** Files under a folder that contain the token. */
async function leaks(dir: string): Promise<string> {
  const { stdout } = await new Deno.Command("grep", {
    args: ["-rlF", TOKEN, dir],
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
  await Deno.writeTextFile(`${dir}/env`, `AGENT_TOKEN=${TOKEN}\n`, {
    mode: 0o600,
  });
  const dev = new DevServer(dir);
  const repo = new Repo(`${dir}/repo`);
  const proxy = new Proxy();
  let failed = false;
  try {
    await Promise.all([dev.start(), repo.create()]);
    const { body } = await app("/v1/info");
    check(body.protocol === PROTOCOL_VERSION, "the app is up", body);
    for (const [name, [title, step]] of Object.entries(steps)) {
      if (names.length && !names.includes(name)) continue;
      console.log(`\n${name}: ${title}`);
      const started = Date.now();
      await step({ dev, proxy, repo });
      console.log(`  (${((Date.now() - started) / 1_000).toFixed(1)} s)`);
    }
    console.log("\nclean: The token stays out of data and logs");
    const found = [await leaks(`${dir}/repo`), await leaks(`${dir}/dev.log`)];
    check(found.join("") === "", "no file has the token", found);
    console.log("\nPASSED");
  } catch (error) {
    failed = true;
    console.error(`\nFAILED ${error instanceof Error ? error.message : error}`);
  } finally {
    await dev.kill();
    await proxy.close();
    await repo.forget();
    if (failed) console.error(`Kept ${dir}`);
    else await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(failed ? 1 : 0);
}

await main(Deno.args);
