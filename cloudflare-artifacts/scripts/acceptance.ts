// SPDX-License-Identifier: MIT
/**
 * Sends a dirty checkout through Artifacts and gets an agent's work back, with
 * the real `swamp` and `git` commands.
 *
 *   deno task acceptance
 *
 * Artifacts is Cloudflare's own simulator in `wrangler dev`, behind the small
 * REST server in `simulator/`. Nothing is created at Cloudflare. It needs
 * `npm ci` in `simulator/`, a signed-in `swamp`, `jq`, and the network, to pull
 * the type that is extended. Everything it makes is in one temporary folder,
 * which is kept only when it fails.
 *
 * @module
 */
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
const API = `http://127.0.0.1:${PORT}/client/v4`;
const API_TOKEN = `acceptance-${crypto.randomUUID()}`;
const BASE_TYPE = "@swamp/cloudflare/artifacts";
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

/** A process and all its descendants: `wrangler` leaves `workerd` behind. */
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

/** Cloudflare's Artifacts simulator in `wrangler dev`. */
class Simulator {
  #child?: Deno.ChildProcess;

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
    this.#child = new Deno.Command("node", {
      cwd: `${ROOT}simulator`,
      args: [
        "node_modules/wrangler/bin/wrangler.js",
        "dev",
        "--ip=127.0.0.1",
        `--port=${PORT}`,
        `--persist-to=${this.dir}/simulator/state`,
        `--env-file=${this.dir}/simulator/env`,
        "--show-interactive-dev-session=false",
      ],
      env: {
        WRANGLER_SEND_METRICS: "false",
        TMPDIR: `${this.dir}/simulator`,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    this.#child.stdout.pipeTo(log.writable).catch(() => {});
    for (const started = Date.now(); Date.now() - started < 120_000;) {
      if (await this.#answers()) return;
      await sleep(200);
    }
    throw new Error("wrangler dev did not start. Run npm ci in simulator/.");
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
    if (await this.#answers()) throw new Error("The simulator still runs.");
  }
}

/** A throwaway Swamp repository with the behavior `code`. */
class Repo {
  #workspace?: string;
  /** Everything that Swamp printed, except what shows a secret on request. */
  readonly output: string[] = [];

  constructor(readonly dir: string, private readonly temporary: string) {}

  readonly env = {
    SWAMP_NO_INBOX_NOTICE: "1",
    CLOUDFLARE_API_BASE_URL: API,
  };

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

/** Files that must not be sent. */
const STAYS = [".env", "debug.log", "ignored/cache.txt"];

/** A checkout with one change of every kind, none of them committed. */
async function dirtyCheckout(parent: string): Promise<string> {
  const dir = `${parent}/checkout`;
  await git(parent, ["init", "-q", "-b", "main", dir]);
  const binary = new Uint8Array(4_096);
  crypto.getRandomValues(binary);
  await write(dir, {
    ".gitignore": "ignored/\n*.log\n",
    "app/main.txt": "one\ntwo\nthree\nfour\nfive\n",
    "binary.bin": binary,
    "deleted.txt": "deleted\n",
    "kept.txt": "kept\n",
    "latin1.txt": new Uint8Array([0x63, 0x61, 0x66, 0xe9, 10]),
    "old name.txt": "a file that is renamed\nand has\na few lines\n",
    "run.sh": "#!/bin/sh\necho hi\n",
    "staged.txt": "before\n",
  });
  await Deno.symlink("kept.txt", `${dir}/link`);
  await commitAll(dir, "PRIVATE HISTORY");
  await write(dir, { "stashed.txt": "stashed\n" });
  await git(dir, ["stash", "push", "-q", "--include-untracked"]);

  await write(dir, { "staged.txt": "staged\n", "deleted.txt": null });
  await git(dir, ["add", "staged.txt"]);
  await git(dir, ["mv", "old name.txt", "new name.txt"]);
  await write(dir, {
    "staged.txt": "staged, then changed again\n",
    "app/main.txt": "one\nTWO\nthree\nfour\nfive\n",
    'new/ünïcode "quoted".txt': "untracked\n",
    ".env": "KEY=PRIVATE KEY\n",
    "ignored/cache.txt": "PRIVATE CACHE\n",
    "debug.log": "PRIVATE LOG\n",
  });
  await Deno.chmod(`${dir}/run.sh`, 0o755);
  await Deno.remove(`${dir}/link`);
  await Deno.symlink("app/main.txt", `${dir}/link`);
  return dir;
}

/** What the agent does. */
const AGENT_WORK: Files = {
  "app/main.txt": "one\nTWO\nthree\nfour\nfive\nsix\n",
  "binary.bin": new Uint8Array([0, 1, 2, 3, 255, 254, 10, 0]),
  "kept.txt": null,
  "latin1.txt": new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0xe8, 10]),
  'new/ünïcode "quoted".txt': "changed by the agent\n",
  "src/added.txt": "no line break at the end",
};

/** Git as an agent elsewhere would use it: with the token in a variable. */
const agentEnv = (token: string) => ({
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
  GIT_TERMINAL_PROMPT: "0",
});

/** A workflow that gives a token to a behavior that knows nothing of it. */
const handOver = (remote: string) =>
  `id: ${crypto.randomUUID()}
name: hand-over
version: 1
jobs:
  - name: main
    steps:
      - name: token
        task:
          type: behavior
          behavior: code
          methodName: createToken
          inputs: { repo: task, scope: read }
      - name: use
        dependsOn:
          - step: token
            condition: { type: succeeded }
        task:
          type: behavior
          behavior: other
          methodName: execute
          inputs:
            run: |
              export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
              export GIT_CONFIG_VALUE_0="Authorization: Bearer $TOKEN"
              git ls-remote ${remote}
            env:
              TOKEN: \${{ data.latest("code", "token-task-read").attributes.token }}
`;

async function accept(dir: string, repo: Repo): Promise<void> {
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
  // Swamp gives a method its arguments and the global arguments in one object.
  const globals = Object.keys(type.globalArguments.properties);
  const clashes = Object.entries(added).flatMap(([name, method]) =>
    Object.keys(method.arguments.shape).filter((key) => globals.includes(key))
      .map((key) => `${name}.${key}`)
  );
  check(!clashes.length, "no argument has the name of a global one", clashes);

  console.log("\nrepo: Create, adopt, read, and list");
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

  console.log("\nsend: A dirty checkout goes out");
  const checkout = await dirtyCheckout(dir);
  console.log(
    (await git(checkout, ["status", "--short"], {
      GIT_OPTIONAL_LOCKS: "0",
    })).replace(/^/gm, "      "),
  );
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
    snapshot.base.commit === await git(checkout, ["rev-parse", "HEAD"]),
    "the record has the base commit",
    snapshot.base,
  );
  console.log(`      ${snapshot.commit} on ${snapshot.branch}`);
  const missing = await repo.run("fetchResult", { repo: "task" });
  check(missing.status === "missing", "before the agent: missing", missing);

  console.log("\nagent: A clone elsewhere, with a token from the vault");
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
  const env = agentEnv(token);
  const agent = `${dir}/agent`;
  await git(
    dir,
    ["clone", "-q", "-b", snapshot.branch, snapshot.remote, agent],
    env,
  );
  const sent = differences(
    await inventory(checkout, false),
    await inventory(agent, false),
  ).filter((path) => !STAYS.includes(path));
  check(!sent.length, "the clone has exactly the files of the checkout", sent);
  const leaked = STAYS.filter((path) => snapshot.files.includes(path));
  check(!leaked.length, `these stayed here: ${STAYS.join(", ")}`, leaked);
  const log = await git(agent, ["log", "--all", "--format=%an %s"]);
  check(log === "Swamp Snapshot of a checkout", "no history was sent", log);

  await repo.swamp(
    ["behavior", "create", "command/shell", "other"],
  );
  await Deno.writeTextFile(
    `${repo.dir}/workflows/workflow-hand-over.yaml`,
    handOver(snapshot.remote),
  );
  await repo.swamp(["workflow", "run", "hand-over"]);
  const listed = await repo.swamp([
    "data",
    "query",
    'behavior("other") && name == "result"',
    "--select",
    "content",
    "--single",
  ]);
  check(
    listed.stdout.includes(snapshot.branch),
    "a workflow passes a new token to another behavior, which can use it",
    listed,
  );

  const push = async () => {
    await git(
      agent,
      ["push", "-q", "origin", `HEAD:refs/heads/${snapshot.resultBranch}`],
      env,
    );
  };
  await push();
  const unchanged = await repo.run("fetchResult", { repo: "task" });
  check(
    unchanged.status === "unchanged" && unchanged.raw === "",
    "a pushed branch without changes: unchanged",
    unchanged,
  );
  await write(agent, AGENT_WORK);
  await git(agent, ["mv", "staged.txt", "moved by agent.txt"]);
  await Deno.chmod(`${agent}/run.sh`, 0o644);
  await commitAll(agent, "Agent work");
  await push();

  console.log("\nfetch: The work comes back as a patch");
  const result = await repo.run("fetchResult", { repo: "task" });
  check(
    !differences(before, await inventory(checkout)).length,
    "the checkout is still untouched",
  );
  check(result.status === "changed", `changed: ${result.files.join(", ")}`);
  check(result.count === 8 && result.commits === 1, "8 files, 1 commit", [
    result.count,
    result.commits,
  ]);

  console.log("\napply: The documented command, on the dirty checkout");
  const command = [
    `swamp data query 'behavior("code") && name == "result-task"'`,
    `--repo-dir "$SWAMP_REPO" --select content.raw --single --json`,
    `| jq -j . | git apply`,
  ].join(" ");
  console.log(`      ${command}`);
  const applied = await new Deno.Command("sh", {
    args: ["-c", command],
    cwd: checkout,
    env: { ...repo.env, SWAMP_REPO: repo.dir },
    stdin: "null",
  }).output();
  check(applied.success, "git apply takes it", decode(applied.stderr));
  const left = differences(
    await inventory(checkout, false),
    await inventory(agent, false),
  );
  check(
    same(left.toSorted(), STAYS),
    "the checkout now has exactly the agent's files, and those that stayed here",
    left,
  );
  const gitChanges = differences(before, await inventory(checkout))
    .filter((path) => path.startsWith(".git/"));
  check(!gitChanges.length, "HEAD, index, and stash are as before", gitChanges);

  console.log("\nclean: Revoke, delete, and look for tokens");
  const revoked = await repo.run("revokeTokens", { repo: "task" });
  check(revoked.count >= 1, `revoked ${revoked.count} tokens`, revoked);
  const refused = await git(agent, ["ls-remote", "origin"], env)
    .then(() => false, () => true);
  check(refused, "the agent's token no longer works");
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
  const again = await repo.run("deleteRepo", { repo: "task" });
  check(again.deleted === false, "deleteRepo again finds nothing", again);
  const kept = await repo.stored("snapshot-task");
  check(
    kept.commit === snapshot.commit,
    "the other records are still there",
    kept,
  );

  const folders = [repo.dir, checkout, agent, `${dir}/tmp`];
  const control = await containing(API_TOKEN, `${dir}/simulator/env`);
  check(control.length === 1, "the search finds a token that is there");
  for (
    const [what, text] of [
      ["any Artifacts token", TOKEN_PREFIX],
      ["the agent's token", token.split("?")[0]],
      ["the API token", API_TOKEN],
    ]
  ) {
    const found = (await Promise.all(
      folders.map((folder) => containing(text, folder)),
    )).flat();
    check(!found.length, `no data, log, or Git config has ${what}`, found);
    const printed = repo.output.join("").includes(text);
    check(!printed, `Swamp never printed ${what}`);
  }
  const temporary = [...Deno.readDirSync(`${dir}/tmp`)]
    .map(({ name }) => name).filter((name) => name.startsWith("swamp-art"));
  check(!temporary.length, "no temporary folder is left", temporary);
}

async function main(): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "cloudflare-artifacts-" }),
  );
  await Deno.mkdir(`${dir}/repo`);
  await Deno.mkdir(`${dir}/tmp`);
  const simulator = new Simulator(dir);
  const repo = new Repo(`${dir}/repo`, `${dir}/tmp`);
  let failed = false;
  try {
    await Promise.all([simulator.start(), repo.create()]);
    await accept(dir, repo);
    console.log("\nPASSED");
  } catch (error) {
    failed = true;
    console.error(`\nFAILED ${error instanceof Error ? error.message : error}`);
  } finally {
    await simulator.stop();
    await repo.forget();
    if (failed) console.error(`Kept ${dir}`);
    else await Deno.remove(dir, { recursive: true });
  }
  Deno.exit(failed ? 1 : 0);
}

await main();
