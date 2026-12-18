// SPDX-License-Identifier: MIT
/**
 * Runs the `code-task` workflow against local servers, with a real Workers AI
 * prompt through the agents app in `wrangler dev`.
 *
 *   deno task example
 *
 * It starts Cloudflare's Artifacts simulator with `cf dev` and the sibling
 * `cloudflare-agents/app` app with `wrangler dev`, on ports 8941 and 8942. A
 * throwaway swamp repository and a dirty Git checkout are made in the system
 * temporary directory, the workflow runs once, and the patch is checked with
 * `git apply --check`. Everything is stopped and removed afterwards.
 *
 * It needs `npm ci` in `simulator/` and `../cloudflare-agents/app/`, a
 * signed-in `swamp` and `wrangler` with Workers AI access, `git`, and `grep`.
 *
 * @module
 */
import { z } from "npm:zod@4";

const ROOT = new URL("..", import.meta.url).pathname;
const AGENTS = new URL("../../cloudflare-agents/", import.meta.url).pathname;
const API_PORT = 8941;
const APP_PORT = 8942;
const API = `http://127.0.0.1:${API_PORT}/client/v4`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const WORKFLOW = "@josh/cloudflare-artifacts/code-task";
const PROMPT =
  "In greet.py, make greet() end its result with an exclamation mark. Also create CHANGES.md with one line that says: greet is louder.";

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

/** One `cf dev` server, killed together with its Vite and `workerd`. */
class CfDev {
  #child?: Deno.ChildProcess;

  constructor(
    private readonly cwd: string,
    private readonly logPath: string,
    private readonly env: Record<string, string>,
  ) {}

  async start(): Promise<void> {
    const log = await Deno.open(this.logPath, {
      create: true,
      append: true,
      write: true,
    });
    this.#child = new Deno.Command("npx", {
      cwd: this.cwd,
      args: ["cf", "dev", "--port", `${API_PORT}`, "--host", "127.0.0.1"],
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

  async stop(): Promise<void> {
    if (!this.#child) return;
    const child = this.#child;
    this.#child = undefined;
    await killTree(child);
  }
}

/** One `wrangler dev` server, killed together with its `workerd`. */
class Wrangler {
  #child?: Deno.ChildProcess;

  constructor(
    private readonly cwd: string,
    private readonly logPath: string,
    private readonly args: string[],
    private readonly env: Record<string, string>,
    private readonly unsetApiBaseUrl = false,
  ) {}

  async start(): Promise<void> {
    const log = await Deno.open(this.logPath, {
      create: true,
      append: true,
      write: true,
    });
    const wrangler = [
      "node_modules/wrangler/bin/wrangler.js",
      "dev",
      ...this.args,
    ];
    this.#child = new Deno.Command(
      this.unsetApiBaseUrl ? "env" : "node",
      {
        cwd: this.cwd,
        args: this.unsetApiBaseUrl
          ? ["-u", "CLOUDFLARE_API_BASE_URL", "node", ...wrangler]
          : wrangler,
        env: this.env,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      },
    ).spawn();
    const keep = async (output: ReadableStream<Uint8Array>) => {
      for await (const chunk of output) await log.write(chunk);
    };
    void Promise.allSettled([
      keep(this.#child.stdout),
      keep(this.#child.stderr),
    ]).then(() => log.close());
  }

  async stop(): Promise<void> {
    if (!this.#child) return;
    const child = this.#child;
    this.#child = undefined;
    await killTree(child);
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
  for (const port of [API_PORT, APP_PORT]) {
    if (!await portFree(port)) {
      throw new Error(`Port ${port} is already in use.`);
    }
  }
  await requireFile(
    `${ROOT}simulator/node_modules/cf/bin/cf`,
    "Run npm ci in cloudflare-artifacts/simulator.",
  );
  await requireFile(
    `${AGENTS}app/node_modules/wrangler/bin/wrangler.js`,
    "Run npm ci in cloudflare-agents/app.",
  );

  const dir = await Deno.realPath(
    await Deno.makeTempDir({
      prefix: "cloudflare-artifacts-example-",
    }),
  );
  await Deno.mkdir(`${dir}/tmp`);
  await Deno.mkdir(`${dir}/tmp-a`);
  await Deno.mkdir(`${dir}/tmp-b`);
  await Deno.mkdir(`${dir}/repo`);
  await Deno.mkdir(`${dir}/state-a`);
  await Deno.mkdir(`${dir}/state-b`);

  const apiToken = crypto.randomUUID().replaceAll("-", "") +
    crypto.randomUUID().replaceAll("-", "");
  const agentToken = crypto.randomUUID() + crypto.randomUUID();
  secrets.push(apiToken, agentToken);

  await Deno.writeTextFile(`${dir}/b.env`, `AGENT_TOKEN=${agentToken}\n`, {
    mode: 0o600,
  });

  const baseEnv = () => {
    const env = Deno.env.toObject();
    delete env.CLOUDFLARE_API_BASE_URL;
    delete env.WRANGLER_LOG_PATH;
    env.WRANGLER_SEND_METRICS = "false";
    env.WRANGLER_HIDE_BANNER = "true";
    return env;
  };
  const simulator = new CfDev(
    `${ROOT}simulator`,
    `${dir}/a.log`,
    {
      ...baseEnv(),
      API_TOKEN: apiToken,
      SIMULATOR_STATE: `${dir}/state-a`,
      TMPDIR: `${dir}/tmp-a`,
      CF_SEND_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
    },
  );
  const app = new Wrangler(
    `${AGENTS}app`,
    `${dir}/b.log`,
    [
      "--ip=127.0.0.1",
      `--port=${APP_PORT}`,
      `--persist-to=${dir}/state-b`,
      `--env-file=${dir}/b.env`,
      "--var=ALLOW_LOCAL_REMOTES:true",
      "--show-interactive-dev-session=false",
    ],
    {
      ...baseEnv(),
      TMPDIR: `${dir}/tmp-b`,
      WRANGLER_LOG_PATH: `${dir}/wrangler-logs-b`,
    },
    true,
  );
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
    console.log("servers: Artifacts simulator and agents app");
    await Promise.all([simulator.start(), app.start()]);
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
    check(true, "both servers answer on 127.0.0.1");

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
      JSON.stringify(steps.filter((step: Json) => step.status !== "succeeded")),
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
      JSON.stringify({ exitCode: agentRun.exitCode, status: agentRun.status }),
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
      `      patch bytes: ${storedPatch.success ? storedPatch.data.length : 0}`,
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
    const applyCheck = await gitTry(checkout, ["apply", "--check", patchPath]);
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
    check(Boolean(match), "createToken's record holds only a vault reference");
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
      `${dir}/state-b`,
      `${dir}/a.log`,
      `${dir}/b.log`,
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
  } catch (error) {
    console.error(`\nFAILED ${
      redact(
        error instanceof Error ? error.message : String(error),
      )
    }`);
    for (const name of ["a.log", "b.log"]) {
      try {
        const text = await Deno.readTextFile(`${dir}/${name}`);
        const tail = text.slice(-3000);
        if (tail.trim()) console.error(`--- ${name} ---\n${redact(tail)}`);
      } catch {
        // The log was not made.
      }
    }
  } finally {
    const stop = async (server: CfDev | Wrangler) => {
      try {
        await server.stop();
      } catch (error) {
        cleanupErrors.push(String(error));
      }
    };
    await Promise.all([stop(simulator), stop(app)]);
    if (workspace) {
      try {
        await swamp.text(["workspace", "remove", workspace]);
      } catch (error) {
        cleanupErrors.push(`workspace remove: ${error}`);
      }
    }
    await sleep(200);
    for (const port of [API_PORT, APP_PORT]) {
      if (!await portFree(port)) {
        cleanupErrors.push(`port ${port} is still in use`);
      }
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
