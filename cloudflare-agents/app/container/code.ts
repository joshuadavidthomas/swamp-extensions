// SPDX-License-Identifier: MIT
/**
 * The container's side of work on code. The Durable Object starts this as root
 * for each step, and does all talking to the Git remote itself: commits come in
 * as a pack, and the agent's work goes out as one.
 *
 * Git's directory is root's and out of the agent's reach. The agent gets a copy
 * of it to look around in, which nothing here ever reads again.
 *
 * @module
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

const ROOT = "/workspace";
const HOME = "/var/lib/code";
const GIT_DIR = `${HOME}/git`;
/** Names the operation whose code is checked out. */
const MARKER = `${HOME}/operation`;
const PACK = `${HOME}/out.pack`;
const AGENT = 10_001;
const MAX_OUTPUT = 1_073_741_824;

/** Why a step cannot be done, for the Durable Object. */
class Problem extends Error {}

/** Run Git on root's directory, with no configuration but that one's. */
function git(args: string[], input?: string | "inherit"): string {
  return execFileSync("git", [`--git-dir=${GIT_DIR}`, ...args], {
    cwd: ROOT,
    env: {
      PATH: "/usr/bin:/bin",
      HOME,
      LC_ALL: "C",
      GIT_WORK_TREE: ROOT,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      // No path in an agent's tree may stand for several files.
      GIT_LITERAL_PATHSPECS: "1",
      // Root works on the agent's files, which Git would refuse.
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: "/dev/null",
    },
    encoding: "utf8",
    input: input === "inherit" ? undefined : input ?? "",
    stdio: [input === "inherit" ? "inherit" : "pipe", "pipe", "inherit"],
    maxBuffer: MAX_OUTPUT,
  });
}

/** Processes of the agent's user. */
function agentProcesses(): string[] {
  return readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      return /^State:\s+[^Z]/m.test(status) &&
        status.includes(`\nUid:\t${AGENT}\t`);
    } catch {
      return false;
    }
  });
}

/** End everything the agent started, so that its files stay as they are. */
function stopAgent(): void {
  for (let tries = 0; agentProcesses().length > 0; tries++) {
    if (tries === 50) throw new Problem("The agent's programs do not stop.");
    // All at once, so none can start another in between.
    spawnSync(process.execPath, ["-e", "process.kill(-1, 'SIGKILL')"], {
      uid: AGENT,
      gid: AGENT,
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** Empty the agent's folder. The folder itself stays: programs are in it. */
function clear(): void {
  stopAgent();
  for (const name of readdirSync(ROOT)) {
    rmSync(`${ROOT}/${name}`, { recursive: true, force: true });
  }
  for (const name of readdirSync(HOME)) {
    rmSync(`${HOME}/${name}`, { recursive: true, force: true });
  }
}

/** Check out the one commit in the pack on this program's input. */
function checkout(
  operation: string,
  commit: string,
  branch: string,
  access: string,
): void {
  clear();
  git(["init", "--quiet", `--initial-branch=${branch}`]);
  // Its parents are not here, and Git has to know.
  writeFileSync(`${GIT_DIR}/shallow`, `${commit}\n`);
  git(["index-pack", "--stdin", "--fix-thin"], "inherit");
  git(["update-ref", `refs/heads/${branch}`, commit]);
  git(["reset", "--quiet", "--hard", commit]);
  cpSync(GIT_DIR, `${ROOT}/.git`, { recursive: true });
  if (access === "write") {
    execFileSync("chown", ["-R", "-h", `${AGENT}:${AGENT}`, ROOT]);
  } else {
    execFileSync("chown", ["-R", "-h", "0:0", ROOT]);
    execFileSync("chmod", ["-R", "go-w,go+rX", ROOT]);
  }
  writeFileSync(MARKER, operation);
}

/** Fail unless this container still has an operation's code. */
function verify(operation: string): void {
  const found = existsSync(MARKER) && readFileSync(MARKER, "utf8");
  if (found !== operation) throw new Problem("workspace_lost");
}

/** Repositories that the agent made or cloned: keep their files, not them. */
function dropInnerRepositories(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.name === ".git") {
      rmSync(path, { recursive: true, force: true });
    } else if (entry.isDirectory()) dropInnerRepositories(path);
  }
}

/** One file the agent changed, as Git names it. */
interface StagedFile {
  status: string | undefined;
  path: string | undefined;
}

/** The agent's files as a tree, and how they differ from the start commit. */
interface Staged {
  tree: string;
  files: StagedFile[];
  count: number;
}

/** The size of the pack in storage. */
interface Packed {
  size: number;
}

type CommandResult = Staged | Packed | void;
type Command = (...args: never[]) => CommandResult;
type Commands = Record<string, Command>;

/** Store the files as a tree, and say how it differs from the start commit. */
function stage(operation: string, start: string, limit: string): Staged {
  verify(operation);
  stopAgent();
  dropInnerRepositories(ROOT);
  // From scratch: the agent can give a changed file its old size and time.
  rmSync(`${GIT_DIR}/index`, { force: true });
  git(["read-tree", start]);
  git(["add", "--all", "--", "."]);
  const fields = git([
    ...["diff-index", "--cached", "--no-renames", "--name-status", "-z"],
    start,
  ]).split("\0");
  const files = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    files.push({ status: fields[at], path: fields[at + 1] });
  }
  return {
    tree: git(["write-tree"]).trim(),
    files: files.slice(0, Number(limit)),
    count: files.length,
  };
}

/** Store the commit that the Durable Object wrote, and pack what it adds. */
function pack(operation: string, start: string, commit: string): Packed {
  verify(operation);
  const text = readFileSync(0, "utf8");
  const id = git(["hash-object", "-t", "commit", "-w", "--stdin"], text).trim();
  if (id !== commit) throw new Problem(`Git made ${id} of commit ${commit}.`);
  mkdirSync(HOME, { recursive: true });
  const name = git(
    ["pack-objects", "--quiet", "--revs", `${HOME}/out`],
    `${commit}\n^${start}\n`,
  ).trim();
  execFileSync("mv", [`${HOME}/out-${name}.pack`, PACK]);
  return { size: statSync(PACK).size };
}

const [command, ...args] = process.argv.slice(2) as [string, ...string[]];
const commands: Commands = {
  checkout,
  clear,
  pack,
  stage,
  verify,
};
try {
  const result = commands[command]?.(...args as never[]);
  console.log(JSON.stringify(result ?? {}));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ problem: message.slice(0, 2_000) }));
  process.exitCode = error instanceof Problem ? 3 : 1;
}
