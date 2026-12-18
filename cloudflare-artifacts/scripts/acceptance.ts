// SPDX-License-Identifier: MIT
/**
 * Sends a dirty checkout through Artifacts, runs the bundled workflow with a
 * local stub agent, and checks the patch it records, with the real `swamp` and
 * `git` commands.
 *
 *   deno task acceptance
 *
 * Artifacts is Cloudflare's own simulator in `cf dev` with the Cloudflare Vite
 * plugin, behind the small REST server in `simulator/`. Nothing is created at
 * Cloudflare. It needs `npm ci` in `simulator/`, a signed-in `swamp`, and the
 * network, to pull the types that are used. Everything it makes is in one
 * temporary folder, which is kept only when it fails.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { extension } from "../extensions/behaviors/artifacts.ts";
import {
  commitAll,
  type Files,
  git,
  inventory,
  write,
} from "../extensions/behaviors/_lib/test_support.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 8973;
const GIT_PORT = 8974;
const API = `http://127.0.0.1:${PORT}/client/v4`;
const API_TOKEN = `acceptance-${crypto.randomUUID()}`;
const BASE_TYPE = "@swamp/cloudflare/artifacts";
const WORKFLOW = "@josh/cloudflare-artifacts/code-task";
/** What every Artifacts token starts with. */
const TOKEN_PREFIX = "art_v2_";

/** JSON whose shape the checks below decide. */
// deno-lint-ignore no-explicit-any
type Json = any;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function check(ok: boolean, what: string, detail: Json = ""): void {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(detail)}`);
  console.log(`  ok  ${what}`);
}

const same = (a: Json, b: Json) => JSON.stringify(a) === JSON.stringify(b);

/** Paths that are not the same in two inventories. */
function differences(
  a: Record<string, string>,
  b: Record<string, string>,
): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((path) => a[path] !== b[path]);
}

/** A process and all its descendants: `cf dev` leaves Vite and `workerd` behind. */
async function tree(root: number): Promise<number[]> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-axo", "pid=,ppid="],
  }).output();
  const rows = decode(stdout).trim().split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = [root];
  for (const pid of found) {
    found.push(...rows.filter(([, ppid]) => ppid === pid).map(([id]) => id));
  }
  return found;
}

/** A self-signed certificate for the simulator, so Git can use a token. */
async function makeCertificate(
  dir: string,
): Promise<{ cert: string; key: string }> {
  const cert = `${dir}/cert.pem`;
  const key = `${dir}/key.pem`;
  const { success, stderr } = await new Deno.Command("openssl", {
    args: [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!success) throw new Error(`openssl: ${decode(stderr)}`);
  return { cert, key };
}

/** Cloudflare's Artifacts simulator in `cf dev`. */
class Simulator {
  #child?: Deno.ChildProcess;

  /** Where the simulator's Artifacts binding listens for Git. */
  gitOrigin = "";

  constructor(private readonly dir: string) {}

  async start(): Promise<void> {
    await Deno.mkdir(`${this.dir}/simulator`);
    await Deno.writeTextFile(
      `${this.dir}/simulator/env`,
      `API_TOKEN=${API_TOKEN}\n`,
      { mode: 0o600 },
    );
    const log = await Deno.open(`${this.dir}/simulator/dev.log`, {
      append: true,
      create: true,
    });
    const env = Deno.env.toObject();
    delete env.CLOUDFLARE_API_BASE_URL;
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    delete env.CLOUDFLARE_API_KEY;
    delete env.CLOUDFLARE_EMAIL;
    Object.assign(env, {
      API_TOKEN,
      GIT_PROXY_ORIGIN: `https://127.0.0.1:${GIT_PORT}`,
      SIMULATOR_STATE: `${this.dir}/simulator/state`,
      CF_SEND_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
      TMPDIR: `${this.dir}/simulator`,
    });
    this.#child = new Deno.Command("npx", {
      cwd: `${ROOT}simulator`,
      args: [
        "cf",
        "dev",
        "--port",
        `${PORT}`,
        "--host",
        "127.0.0.1",
      ],
      env,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const decoder = new TextDecoder();
    let output = "";
    void (async () => {
      try {
        for await (const chunk of this.#child!.stdout) {
          output += decoder.decode(chunk, { stream: true });
          await log.write(chunk);
          const found = output.match(
            /Local Artifacts Git remotes[^:]*: (http:\/\/127\.0\.0\.1:\d+)\/git/,
          );
          if (found && !this.gitOrigin) this.gitOrigin = found[1];
        }
      } catch {
        // The stream closed with the process.
      }
    })();
    for (const started = Date.now(); Date.now() - started < 120_000;) {
      if (this.gitOrigin && await this.#answers()) return;
      await sleep(200);
    }
    throw new Error("cf dev did not start. Run npm ci in simulator/.");
  }

  async #answers(): Promise<boolean> {
    try {
      const { status, body } = await fetch(API);
      await body?.cancel();
      return status === 401;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    if (!this.#child) return;
    for (const pid of await tree(this.#child.pid)) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    await this.#child.status;
    for (const started = Date.now(); Date.now() - started < 5_000;) {
      if (!await this.#answers()) return;
      await sleep(100);
    }
    throw new Error("The simulator still runs.");
  }
}

/** HTTPS in front of the simulator's plain-HTTP Artifacts Git server. */
class GitProxy {
  #server?: Deno.HttpServer;

  constructor(
    private readonly origin: string,
    private readonly certificate: { cert: string; key: string },
  ) {}

  start(): void {
    const cert = Deno.readTextFileSync(this.certificate.cert);
    const key = Deno.readTextFileSync(this.certificate.key);
    this.#server = Deno.serve({
      hostname: "127.0.0.1",
      port: GIT_PORT,
      cert,
      key,
      onListen: () => {},
    }, async (request) => {
      const url = new URL(request.url);
      const target = `${this.origin}${url.pathname}${url.search}`;
      const headers = new Headers(request.headers);
      headers.set("host", new URL(this.origin).host);
      const auth = headers.get("authorization");
      if (auth?.startsWith("Basic ")) {
        try {
          const pair = atob(auth.slice(6));
          headers.set(
            "authorization",
            `Bearer ${pair.slice(pair.indexOf(":") + 1)}`,
          );
        } catch {
          // Leave a malformed header for the server to refuse.
        }
      }
      const body = request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.arrayBuffer();
      const response = await fetch(target, {
        method: request.method,
        headers,
        body,
        redirect: "manual",
      });
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    });
  }

  async stop(): Promise<void> {
    await this.#server?.shutdown();
  }
}

interface RepoEnvironment {
  SWAMP_NO_INBOX_NOTICE: string;
  CLOUDFLARE_API_BASE_URL: string;
  GIT_SSL_CAINFO: string;
}

/** A throwaway Swamp repository with the behavior `code`. */
class Repo {
  #workspace?: string;
  /** Everything that Swamp printed, except what shows a secret on request. */
  readonly output: string[] = [];

  readonly env: RepoEnvironment;

  constructor(
    readonly dir: string,
    private readonly temporary: string,
    certificate: string,
  ) {
    this.env = {
      SWAMP_NO_INBOX_NOTICE: "1",
      CLOUDFLARE_API_BASE_URL: API,
      GIT_SSL_CAINFO: certificate,
    };
  }

  async swamp(args: string[], stdin?: string): Promise<Json> {
    const { success, out, err } = await this.#spawn(args, stdin);
    if (args[1] !== "read-secret") this.output.push(out, err);
    if (!success) {
      throw new Error(`swamp ${args.slice(0, 4).join(" ")}: ${out}${err}`);
    }
    // Pulling prints one object for each step.
    return JSON.parse(out.split(/^(?=\{)/m).at(-1)!);
  }

  async #spawn(args: string[], stdin = "") {
    const child = new Deno.Command("swamp", {
      args: [...args, "--json"],
      cwd: this.dir,
      env: { ...this.env, TMPDIR: this.temporary },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    await new Blob([stdin]).stream().pipeTo(child.stdin).catch(() => {});
    const { success, stdout, stderr } = await child.output();
    return { success, out: decode(stdout), err: decode(stderr) };
  }

  async create(): Promise<void> {
    const { workspace } = await this.swamp(["repo", "init", "--tool", "none"]);
    this.#workspace = workspace?.registered ? workspace.name : undefined;
    await this.swamp(["extension", "pull", BASE_TYPE]);
    await this.swamp(["extension", "pull", "@swamp/git"]);
    await this.swamp(["extension", "source", "add", ROOT]);
    await this.swamp(["vault", "put", "default", "CF_TOKEN"], API_TOKEN);
    await this.swamp([
      ...["behavior", "create", extension.type, "code"],
      ...["--global-arg", "name=code"],
      ...["--global-arg", "account_id=acceptance"],
      ...["--global-arg", "namespace=default"],
      ...["--global-arg", 'apiToken=${{ vault.get("default", "CF_TOKEN") }}'],
    ]);
  }

  /** Run a method in a new process; returns what it stored. */
  async run(name: string, inputs: Record<string, string> = {}): Promise<Json> {
    const { dataArtifacts } = await this.swamp([
      ...["behavior", "run", "code", name],
      ...Object.entries(inputs).flatMap(([k, v]) => ["--input", `${k}=${v}`]),
    ]);
    return dataArtifacts.at(-1).attributes;
  }

  /** The failure of a method that must fail. */
  async refuses(name: string, inputs: Record<string, string>): Promise<string> {
    try {
      await this.run(name, inputs);
    } catch (error) {
      return String(error);
    }
    throw new Error(`${name} did not fail.`);
  }

  async stored(name: string): Promise<Json> {
    return await this.swamp([
      "data",
      "query",
      `behavior("code") && name == "${name}"`,
      "--select",
      "content",
      "--single",
    ]);
  }

  async query(predicate: string): Promise<Json> {
    return await this.swamp([
      "data",
      "query",
      predicate,
      "--select",
      "content",
      "--single",
    ]);
  }

  /** Swamp lists every new repository; take this one off again. */
  async forget(): Promise<void> {
    if (this.#workspace) {
      await this.swamp(["workspace", "remove", this.#workspace]);
    }
  }
}

/** Files under a folder that contain a text. */
async function containing(text: string, dir: string): Promise<string[]> {
  const { stdout } = await new Deno.Command("grep", {
    args: ["-rlaF", "-e", text, dir],
  }).output();
  return decode(stdout).split("\n").filter(Boolean);
}

/** Work files encoded for the stub agent. */
function encodeWork(files: Files) {
  return Object.fromEntries(
    Object.entries(files).map(([path, content]) => {
      if (content === null) return [path, null];
      const bytes = content instanceof Uint8Array
        ? content
        : new TextEncoder().encode(content);
      return [path, bytes.toBase64()];
    }),
  ) satisfies Record<string, string | null>;
}

/** A stub agent extension, standing in for @josh/cloudflare-agents/runner. */
async function writeStub(
  parent: string,
  work: Files,
  agentDir: string,
): Promise<string> {
  const stub = `${parent}/agent-stub`;
  await Deno.mkdir(`${stub}/extensions/behaviors`, { recursive: true });
  await Deno.writeTextFile(
    `${stub}/work.json`,
    JSON.stringify(encodeWork(work)),
  );
  await Deno.writeTextFile(
    `${stub}/manifest.yaml`,
    `manifestVersion: 1
name: "@acceptance/agent-stub"
version: "2026.12.18.1"
license: MIT
paths:
  base: manifest
behaviors:
  - extensions/behaviors/agent.ts
`,
  );
  await Deno.writeTextFile(
    `${stub}/extensions/behaviors/agent.ts`,
    `// SPDX-License-Identifier: MIT
import { z } from "npm:zod@4.6.7";

const WORK = ${JSON.stringify(`${stub}/work.json`)};
const AGENT_DIR = ${JSON.stringify(agentDir)};
const SIMULATOR_API = ${
      JSON.stringify(`${API}/accounts/acceptance/artifacts/namespaces/default`)
    };
const SIMULATOR_ENV = ${JSON.stringify(`${parent}/simulator/env`)};

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface SimulatorReply<T> {
  success: boolean;
  result: T;
  errors: { message?: string }[];
}

async function simulatorApiToken(): Promise<string> {
  const text = await Deno.readTextFile(SIMULATOR_ENV);
  const line = text.split("\\n").find((item) => item.startsWith("API_TOKEN="));
  if (!line) throw new Error("The simulator's env file has no API_TOKEN.");
  return line.slice("API_TOKEN=".length);
}

async function simulator<T>(
  method: string,
  path: string,
  apiToken: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(\`\${SIMULATOR_API}\${path}\`, {
    method,
    headers: {
      Authorization: \`Bearer \${apiToken}\`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const reply = await response.json() as SimulatorReply<T>;
  if (!reply.success) {
    throw new Error(reply.errors.map(({ message }) => message ?? "error").join("; "));
  }
  return reply.result;
}

async function runGit(cwd: string, args: string[], token: string) {
  const env = {
    ...Deno.env.toObject(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Acceptance Agent",
    GIT_AUTHOR_EMAIL: "agent@example.invalid",
    GIT_COMMITTER_NAME: "Acceptance Agent",
    GIT_COMMITTER_EMAIL: "agent@example.invalid",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: \`Authorization: Bearer \${token}\`,
  };
  const { success, stdout, stderr } = await new Deno.Command("git", {
    cwd,
    args,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!success) {
    throw new Error(\`git \${args[0]} failed: \${decode(stderr)}\`);
  }
  return decode(stdout).trimEnd();
}

export const behavior = {
  type: "@acceptance/agent-stub/agent",
  version: "2026.12.18.1",
  description: "A stub agent for acceptance tests.",
  globalArguments: z.object({}),
  resources: {},
  methods: {
    run: {
      description: "Clone, change files, commit, and push the result branch",
      arguments: z.object({
        name: z.string(),
        prompt: z.string(),
        codeRepo: z.string(),
        codeCommit: z.string(),
        codeBranch: z.string(),
      }),
      execute: async (args: Record<string, string>) => {
        const apiToken = await simulatorApiToken();
        const repo = await simulator<{ remote: string }>(
          "GET",
          \`/repos/\${encodeURIComponent(args.codeRepo)}\`,
          apiToken,
        );
        const minted = await simulator<{ plaintext: string }>(
          "POST",
          "/tokens",
          apiToken,
          { repo: args.codeRepo, scope: "write", ttl: 600 },
        );
        const token = minted.plaintext;
        await Deno.remove(AGENT_DIR, { recursive: true }).catch(() => {});
        await runGit(
          ${JSON.stringify(parent)},
          ["clone", "-q", repo.remote, AGENT_DIR],
          token,
        );
        await runGit(
          AGENT_DIR,
          ["checkout", "-q", "-b", args.codeBranch, args.codeCommit],
          token,
        );
        const work = JSON.parse(await Deno.readTextFile(WORK)) as Record<
          string,
          string | null
        >;
        for (const [path, content] of Object.entries(work)) {
          const file = \`\${AGENT_DIR}/\${path}\`;
          if (content === null) {
            await Deno.remove(file);
            continue;
          }
          await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), {
            recursive: true,
          });
          await Deno.writeFile(
            file,
            Uint8Array.from(atob(content), (c) => c.charCodeAt(0)),
          );
        }
        await runGit(AGENT_DIR, ["add", "-A", "--", "."], token);
        await runGit(
          AGENT_DIR,
          ["commit", "-q", "-m", "Agent work"],
          token,
        );
        await runGit(
          AGENT_DIR,
          ["push", "-q", "--no-verify", "origin", \`HEAD:refs/heads/\${args.codeBranch}\`],
          token,
        );
        return { dataHandles: [] };
      },
    },
  },
};
`,
  );
  return stub;
}

/** A checkout with one change of every kind, none of them committed. */
async function dirtyCheckout(
  parent: string,
  name: string,
  options: { secret?: boolean; binary?: boolean } = {},
): Promise<string> {
  const dir = `${parent}/${name}`;
  await git(parent, ["init", "-q", "-b", "main", dir]);
  const binary = new Uint8Array(4_096);
  crypto.getRandomValues(binary);
  const files: Files = {
    ".gitignore": "ignored/\n*.log\n",
    "app/main.txt": "one\ntwo\nthree\nfour\nfive\n",
    "deleted.txt": "deleted\n",
    "kept.txt": "kept\n",
    "old name.txt": "a file that is renamed\nand has\na few lines\n",
    "run.sh": "#!/bin/sh\necho hi\n",
    "staged.txt": "before\n",
  };
  if (options.binary !== false) {
    files["binary.bin"] = binary;
    files["latin1.txt"] = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 10]);
  }
  await write(dir, files);
  await commitAll(dir, "PRIVATE HISTORY");
  await write(dir, { "stashed.txt": "stashed\n" });
  await git(dir, ["stash", "push", "-q", "--include-untracked"]);

  await write(dir, { "staged.txt": "staged\n", "deleted.txt": null });
  await git(dir, ["add", "staged.txt"]);
  await git(dir, ["mv", "old name.txt", "new name.txt"]);
  const changed: Files = {
    "staged.txt": "staged, then changed again\n",
    "app/main.txt": "one\nTWO\nthree\nfour\nfive\n",
    'new/ünïcode "quoted".txt': "untracked\n",
    "ignored/cache.txt": "PRIVATE CACHE\n",
    "debug.log": "PRIVATE LOG\n",
  };
  if (options.secret) changed[".env"] = "KEY=PRIVATE KEY\n";
  await write(dir, changed);
  await Deno.chmod(`${dir}/run.sh`, 0o755);
  return dir;
}

/** What the stub agent does in the workflow checkout. */
const WORKFLOW_WORK: Files = {
  "app/main.txt": "one\nTWO\nthree\nfour\nfive\nsix\n",
  "staged.txt": null,
  "kept.txt": "still kept\n",
  'new/ünïcode "quoted".txt': "changed by the agent\n",
  "src/added.txt": "no line break at the end",
};

const PROMPT = "Make the changes.";

async function accept(
  dir: string,
  repo: Repo,
  secrets: string[],
): Promise<void> {
  const [added] = extension.methods;

  console.log("\ntype: The methods are on the pulled type");
  const type = await repo.swamp(
    ["behavior", "type", "describe", extension.type, "--compact"],
  );
  const names = type.methods.map(({ name }: Json) => name);
  const wanted = Object.keys(added);
  check(
    [...wanted, "create", "sync"].every((name) => names.includes(name)),
    `${extension.type} ${type.version} has ${names.join(", ")}`,
    names,
  );
  check(!names.includes("fetchResult"), "fetchResult is gone", names);
  // Swamp gives a method its arguments and the global arguments in one object.
  const globals = Object.keys(type.globalArguments.properties);
  const clashes = Object.entries(added).flatMap(([name, method]) =>
    Object.keys(method.arguments.shape).filter((key) => globals.includes(key))
      .map((key) => `${name}.${key}`)
  );
  check(!clashes.length, "no argument has the name of a global one", clashes);

  console.log("\nrepo: Create, adopt, list, and send a dirty checkout");
  const created = await repo.run("createRepo", { repo: "task" });
  check(created.created === true, "createRepo creates", created);
  const adopted = await repo.run("createRepo", { repo: "task" });
  check(
    adopted.created === false && adopted.id === created.id,
    "createRepo again adopts the same repo",
    adopted,
  );
  const { repos } = await repo.run("listRepos");
  check(
    same(repos.map(({ repo }: Json) => repo), ["task"]),
    "listRepos",
    repos,
  );

  const checkout = await dirtyCheckout(dir, "checkout", { secret: true });
  const before = await inventory(checkout);
  const secret = await repo.refuses("sendCheckout", {
    repo: "task",
    path: checkout,
  });
  check(secret.includes(".env"), "a file named .env is refused", secret);
  const snapshot = await repo.run("sendCheckout", {
    repo: "task",
    path: checkout,
    exclude: '[".env"]',
  });
  const untouched = differences(before, await inventory(checkout));
  check(
    !untouched.length,
    `all ${
      Object.keys(before).length
    } files and folders of the checkout, .git included, are untouched`,
    untouched,
  );
  check(
    snapshot.branch === "main" &&
      snapshot.resultBranch === `result/${snapshot.commit.slice(0, 12)}`,
    "the snapshot names the commit and the result branch",
    snapshot,
  );
  const stayed = [".env", "debug.log", "ignored/cache.txt"];
  const leaked = stayed.filter((path) => snapshot.files.includes(path));
  check(!leaked.length, `these stayed here: ${stayed.join(", ")}`, leaked);
  const listed: string[] = [];
  for (
    const path of (await git(checkout, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ])).split("\0").filter(Boolean)
  ) {
    if (path === ".env") continue;
    if (await Deno.lstat(`${checkout}/${path}`).catch(() => null)) {
      listed.push(path);
    }
  }
  check(
    same(snapshot.files.toSorted(), listed.toSorted()),
    "the sent files are the non-ignored files on disk, minus .env",
    { sent: snapshot.files, listed },
  );

  console.log("\ntoken: createToken keeps only a vault reference");
  await repo.run("createToken", { repo: "task", scope: "write" });
  const record = await repo.stored("token-task-write");
  const [, vault, key] = record.token.match(
    /^\$\{\{ *vault\.get\(['"]?([^'",]+)['"]?, *['"]?([^'")]+)['"]?\) *\}\}$/,
  ) ?? [];
  check(Boolean(key), "the record only refers to the vault", record.token);
  const { value: token } = await repo.swamp(
    ["vault", "read-secret", vault, key],
  );
  check(String(token).startsWith(TOKEN_PREFIX), "the vault has the token");
  secrets.push(String(token));

  const wrong = await repo.refuses("deleteRepo", {
    repo: "task",
    id: "another",
  });
  check(
    wrong.includes("not the recorded one"),
    "deleteRepo refuses a repo with another id",
    wrong,
  );
  const deleted = await repo.run("deleteRepo", { repo: "task" });
  check(deleted.deleted === true, "deleteRepo deletes", deleted);

  console.log("\nworkflow: Copy, agent, @swamp/git diff, and cleanup");
  const agentDir = `${dir}/workflow-agent`;
  const stub = await writeStub(dir, WORKFLOW_WORK, agentDir);
  await repo.swamp(["extension", "source", "add", stub]);
  await repo.swamp([
    "behavior",
    "create",
    "@acceptance/agent-stub/agent",
    "agent",
  ]);
  const validation = await repo.swamp(["workflow", "validate", WORKFLOW]);
  check(validation.passed === true, "the workflow validates", validation);

  const workflowCheckout = await dirtyCheckout(dir, "workflow-checkout", {
    binary: false,
  });
  const beforeRun = await inventory(workflowCheckout);
  const run = await repo.swamp([
    "workflow",
    "run",
    WORKFLOW,
    "--input",
    "repo=workflow",
    "--input",
    `path=${workflowCheckout}`,
    "--input",
    `prompt=${PROMPT}`,
  ]);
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
    "all steps ran in order, with deleteRepo last",
    steps,
  );
  check(
    !differences(beforeRun, await inventory(workflowCheckout)).length,
    "the workflow left the checkout unchanged",
  );

  const workflowSnapshot = await repo.stored("snapshot-workflow");
  const diff = await repo.query(
    'behavior("code-task-diff") && name == "diff"',
  );
  const patch = z.string().min(1).safeParse(diff.raw);
  if (!patch.success) {
    throw new Error(`the patch is not text: ${JSON.stringify(diff)}`);
  }
  check(true, "the patch is stored as Swamp data", diff);
  check(
    patch.data.includes("diff --git a/app/main.txt b/app/main.txt") &&
      patch.data.includes("+no line break at the end"),
    "the patch contains the agent's changes",
  );
  check(
    diff.base === workflowSnapshot.commit,
    "the patch compares the result branch with the snapshot commit",
    { base: diff.base, commit: workflowSnapshot.commit },
  );

  console.log("\napply: The patch, on the dirty checkout");
  const patchPath = `${dir}/workflow.patch`;
  await Deno.writeTextFile(patchPath, patch.data);
  await git(workflowCheckout, ["apply", "--check", patchPath]);
  await git(workflowCheckout, ["apply", patchPath]);
  check(
    (await Deno.readTextFile(`${workflowCheckout}/app/main.txt`)).includes(
      "six",
    ),
    "the patch changed app/main.txt",
  );
  check(
    await Deno.readTextFile(`${workflowCheckout}/src/added.txt`) ===
      WORKFLOW_WORK["src/added.txt"],
    "the patch added src/added.txt",
  );
  await Promise.all(
    ["staged.txt", "kept.txt"].map(async (path) => {
      const content = await Deno.readTextFile(`${workflowCheckout}/${path}`)
        .catch(() => null);
      check(
        content === WORKFLOW_WORK[path],
        `the patch set ${path} to what the agent left`,
        content,
      );
    }),
  );
  check(
    await Deno.readTextFile(`${workflowCheckout}/debug.log`) ===
      "PRIVATE LOG\n",
    "ignored files stayed in the checkout",
  );
  const deletedRepo = await repo.stored("repo-workflow");
  check(
    deletedRepo.exists === false && deletedRepo.deleted === true,
    "the workflow deleted the throwaway repo",
    deletedRepo,
  );

  console.log("\ncleanup: The workflow deletes the repo after a failure too");
  const failingCheckout = await dirtyCheckout(dir, "failing", {
    secret: true,
    binary: false,
  });
  const failingBefore = await inventory(failingCheckout);
  let failedRun = "";
  try {
    await repo.swamp([
      "workflow",
      "run",
      WORKFLOW,
      "--input",
      "repo=failing",
      "--input",
      `path=${failingCheckout}`,
      "--input",
      `prompt=${PROMPT}`,
    ]);
  } catch (error) {
    failedRun = String(error);
  }
  check(
    failedRun.includes(".env"),
    "the workflow failed at the secret",
    failedRun,
  );
  const failedRepo = await repo.stored("repo-failing");
  check(
    failedRepo.exists === false && failedRepo.deleted === true,
    "deleteRepo ran after the failure",
    failedRepo,
  );
  check(
    !differences(failingBefore, await inventory(failingCheckout)).length,
    "the failed run left its checkout unchanged",
  );
  const afterRepos = await repo.run("listRepos");
  check(
    afterRepos.count === 0,
    "no repo is left in the namespace",
    afterRepos,
  );

  console.log("\ntokens: no token is in data, logs, or temporary files");
  const readRecord = await repo.stored("token-workflow-read");
  const [, readVault, readKey] = readRecord.token.match(
    /^\$\{\{ *vault\.get\(['"]?([^'",]+)['"]?, *['"]?([^'")]+)['"]?\) *\}\}$/,
  ) ?? [];
  if (readKey) {
    const { value } = await repo.swamp(
      ["vault", "read-secret", readVault, readKey],
    );
    secrets.push(String(value));
  }
  const folders = [
    repo.dir,
    checkout,
    workflowCheckout,
    failingCheckout,
    stub,
    `${dir}/tmp`,
  ];
  const control = await containing(API_TOKEN, `${dir}/simulator/env`);
  check(control.length === 1, "the search finds a token that is there");
  const printed = repo.output.join("");
  for (const secret of [API_TOKEN, ...secrets]) {
    for (const folder of folders) {
      const found = await containing(secret, folder);
      check(
        !found.length,
        `no data, log, or Git config has token ${secret.slice(0, 8)}...`,
        found,
      );
    }
    const prefix = secret.startsWith(TOKEN_PREFIX)
      ? secret.split("?")[0]
      : secret;
    check(
      !printed.includes(prefix) && !printed.includes(secret),
      `Swamp never printed token ${secret.slice(0, 8)}...`,
    );
  }
  const temporary = [...Deno.readDirSync(`${dir}/tmp`)]
    .map(({ name }) => name).filter((name) => name.startsWith("swamp-art"));
  check(!temporary.length, "no temporary folder is left", temporary);
}

function scratchDirs(): Set<string> {
  try {
    return new Set(
      [...Deno.readDirSync("/tmp")]
        .map(({ name }) => name)
        .filter((name) => name.startsWith("cloudflare-artifacts-")),
    );
  } catch {
    return new Set();
  }
}

async function main(): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "cloudflare-artifacts-" }),
  );
  await Deno.mkdir(`${dir}/repo`);
  await Deno.mkdir(`${dir}/tmp`);
  const certificate = await makeCertificate(dir);
  const simulator = new Simulator(dir);
  const repo = new Repo(`${dir}/repo`, `${dir}/tmp`, certificate.cert);
  const secrets: string[] = [];
  const scratchBefore = scratchDirs();
  let proxy: GitProxy | undefined;
  let failed = false;
  try {
    await simulator.start();
    proxy = new GitProxy(simulator.gitOrigin, certificate);
    proxy.start();
    await repo.create();
    await accept(dir, repo, secrets);
    console.log("\nPASSED");
  } catch (error) {
    failed = true;
    console.error(`\nFAILED ${error instanceof Error ? error.message : error}`);
  } finally {
    await proxy?.stop();
    await simulator.stop();
    await repo.forget();
    const after = scratchDirs();
    for (const name of after) {
      if (!scratchBefore.has(name)) {
        await Deno.remove(`/tmp/${name}`, { recursive: true }).catch(() => {});
      }
    }
    if (failed) console.error(`Kept ${dir}`);
    else await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(failed ? 1 : 0);
}

await main();
