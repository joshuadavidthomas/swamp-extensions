// SPDX-License-Identifier: MIT
/**
 * Runs one published T3 Code release in a temporary folder, apart from any
 * installation on this machine: its own home, data folder, port and npm cache,
 * none of this process's environment, and no agent to start.
 *
 * Nothing here prints what the server writes, since that can hold a token.
 * @module
 */
import {
  type Fetcher,
  fetchPublic,
  fetchText,
  type JsonObject,
  parseObject,
} from "../../scripts/spec_report.ts";
import type { CliResult } from "../extensions/behaviors/_lib/cli.ts";

/** A published release and the commit its source was tagged at. */
export type Release = { version: string; commit: string };

const REPOSITORY = "https://github.com/pingdotgg/t3code";
const LATEST_URL = "https://registry.npmjs.org/t3/latest";
const STABLE = /^\d+\.\d+\.\d+$/;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const COMMAND_MS = 60_000;
const INSTALL_MS = 5 * 60_000;
const START_MS = 90_000;
const STOP_MS = 15_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ask again until `read` finds something, for steps the server does later. */
export async function until<T>(
  what: string,
  read: () => Promise<T | undefined>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await read();
    if (found !== undefined) return found;
    await pause(250);
  }
  throw new Error(`Gave up waiting for ${what}.`);
}

interface Command {
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
}

/** Programs that this check started and that have not ended. */
const running = new Set<Deno.ChildProcess>();

/**
 * Start a program with only the environment given, in a process group of its
 * own. `t3` is a launcher for another program, so both must end together.
 */
function spawn(
  bin: string,
  { env, ...options }: Deno.CommandOptions,
): Deno.ChildProcess {
  const child = new Deno.Command(bin, {
    ...options,
    env: { PATH: SYSTEM_PATH, LANG: "C", NO_COLOR: "1", ...env },
    clearEnv: true,
    detached: true,
  }).spawn();
  running.add(child);
  child.status.finally(() => running.delete(child));
  return child;
}

/** Signal a started program and everything it started in turn. */
function signalGroup({ pid }: Deno.ChildProcess, signal: Deno.Signal): void {
  try {
    Deno.kill(-pid, signal);
  } catch (error) {
    // The whole group has already ended.
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function pipeBestEffort(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
): Promise<void> {
  try {
    await source.pipeTo(destination);
  } catch (error) {
    if (
      !(error instanceof Deno.errors.BrokenPipe) &&
      !(error instanceof Deno.errors.BadResource)
    ) {
      throw error;
    }
  }
}

async function readTextIfPresent(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return "";
    throw error;
  }
}

/** Run a program to its end with only the environment given. */
export async function run(
  bin: string,
  { args, env, cwd, stdin = "", timeoutMs = COMMAND_MS }: Command,
): Promise<CliResult> {
  const child = spawn(bin, {
    args,
    cwd,
    env,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup(child, "SIGKILL");
  }, timeoutMs);
  try {
    const [output] = await Promise.all([
      child.output(),
      pipeBestEffort(new Response(stdin).body!, child.stdin),
    ]);
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    if (timedOut) {
      const name = bin.split("/").at(-1);
      throw new Error(`${name} ${args[0]} took over ${timeoutMs} ms.`);
    }
    return {
      code: output.code,
      stdout: decode(output.stdout),
      stderr: decode(output.stderr),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Run a step that everything after it needs. */
async function must(
  what: string,
  bin: string,
  command: Command,
): Promise<string> {
  const { code, stdout, stderr } = await run(bin, command);
  if (code === 0) return stdout;
  throw new Error(`${what} failed (exit ${code}): ${stderr.slice(-1_000)}`);
}

/** Find the npm `latest` release, or the given one, and its tagged commit. */
export async function findRelease(
  wanted?: string,
  fetcher: Fetcher = fetchPublic,
): Promise<Release> {
  const version = wanted ??
    String(
      parseObject(await fetchText(LATEST_URL, fetcher), LATEST_URL)
        .version,
    );
  if (!STABLE.test(version)) {
    throw new Error(`${version} is not a stable T3 Code version.`);
  }
  // A tag listing is not rate limited the way GitHub's API is.
  const tag = `refs/tags/v${version}`;
  const listing = await must("Listing T3 Code's tags", "git", {
    args: ["ls-remote", REPOSITORY, tag, `${tag}^{}`],
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    // Outside any repository, whose settings could redirect the request.
    cwd: "/",
  });
  return { version, commit: taggedCommit(listing, tag) };
}

/** The commit behind a tag. An annotated tag lists its commit as `tag^{}`. */
export function taggedCommit(listing: string, tag: string): string {
  const refs = new Map(
    listing.trim().split("\n").map((line) => {
      const [commit, ref] = line.split("\t");
      return [ref, commit];
    }),
  );
  const commit = refs.get(`${tag}^{}`) ?? refs.get(tag);
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${REPOSITORY} has no tag ${tag.split("/").at(-1)}.`);
  }
  return commit;
}

/** Find a program on the caller's PATH, which the server never sees. */
async function which(name: string): Promise<string> {
  for (const folder of (Deno.env.get("PATH") ?? "").split(":")) {
    const path = `${folder}/${name}`;
    const found = await Deno.stat(path).then(
      (info) => info.isFile,
      () => false,
    );
    if (folder && found) return path;
  }
  throw new Error(`This check needs ${name} on PATH.`);
}

function freePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = listener.addr;
  listener.close();
  return port;
}

/** A running release. `t3` runs its command line against the same data. */
export class Throwaway {
  readonly #root: string;
  readonly #node: string;
  readonly #launcher: string;
  readonly #env: Record<string, string>;
  readonly #port = freePort();
  #server?: Deno.ChildProcess;

  private constructor(root: string, node: string) {
    this.#root = root;
    this.#node = node;
    this.#launcher = `${root}/npm/node_modules/t3/bin/t3.mjs`;
    this.#env = {
      HOME: `${root}/home`,
      T3CODE_HOME: this.dataDir,
      TMPDIR: `${root}/tmp`,
      SHELL: "/bin/sh",
      GIT_CONFIG_GLOBAL: "/dev/null",
      DO_NOT_TRACK: "1",
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_NO_BROWSER: "true",
      // Lets events reach the receiver this check runs.
      T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1",
    };
  }

  get origin(): string {
    return `http://127.0.0.1:${this.#port}`;
  }
  get dataDir(): string {
    return `${this.#root}/data`;
  }
  /** A folder for projects and files. */
  get workDir(): string {
    return `${this.#root}/work`;
  }

  /** Install a release, start it, hand it to `use`, then remove every trace. */
  static async with<T>(
    { version }: Release,
    use: (server: Throwaway) => Promise<T>,
  ): Promise<T> {
    // The real path, as the server reports paths with links resolved.
    const root = await Deno.realPath(
      await Deno.makeTempDir({ prefix: "t3code-check-" }),
    );
    const server = new Throwaway(root, await which("node"));
    let removed: Promise<void> | undefined;
    // An interrupt makes `use` fail too, and both then wait for one removal.
    const remove = () => removed ??= server.#remove();
    const interrupted = async () => {
      await remove();
      Deno.exit(1);
    };
    const signals: Deno.Signal[] = ["SIGINT", "SIGTERM"];
    for (const signal of signals) Deno.addSignalListener(signal, interrupted);
    try {
      await server.#install(version);
      await server.#start(version);
      return await use(server);
    } finally {
      await remove();
      for (const signal of signals) {
        Deno.removeSignalListener(signal, interrupted);
      }
    }
  }

  /** Run `t3` with arguments that name this data folder where it matters. */
  t3(
    args: string[],
    { stdin, cwd = this.workDir }: { stdin?: string; cwd?: string } = {},
  ): Promise<CliResult> {
    return run(this.#node, {
      args: [this.#launcher, ...args],
      env: this.#env,
      stdin,
      cwd,
    });
  }

  /** Run a `t3` command that must succeed, without quoting what it printed. */
  async t3Json(args: string[]): Promise<JsonObject> {
    const { code, stdout } = await this.t3(args);
    const label = `t3 ${args.slice(0, 3).join(" ")}`;
    if (code !== 0) throw new Error(`${label} failed (exit ${code}).`);
    return parseObject(stdout, `The output of ${label}`);
  }

  async #install(version: string): Promise<void> {
    for (const name of ["home", "tmp", "npm", "work", "data/userdata"]) {
      await Deno.mkdir(`${this.#root}/${name}`, { recursive: true });
    }
    await must(`Installing t3@${version}`, await which("npm"), {
      args: [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--save-exact",
        `--prefix=${this.#root}/npm`,
        `t3@${version}`,
      ],
      env: {
        // npm starts the first node on PATH.
        PATH: `${this.#node.replace(/\/[^/]+$/, "")}:${SYSTEM_PATH}`,
        HOME: `${this.#root}/home`,
        npm_config_cache: `${this.#root}/npm-cache`,
        npm_config_userconfig: `${this.#root}/home/.npmrc`,
      },
      cwd: `${this.#root}/npm`,
      timeoutMs: INSTALL_MS,
    });
    // The package downloads the build for this platform on first use, and
    // checks it against the release's checksums.
    const printed = await must(`Running t3@${version}`, this.#node, {
      args: [this.#launcher, "--version"],
      env: this.#env,
      timeoutMs: INSTALL_MS,
    });
    if (!printed.includes(version)) {
      throw new Error(`t3@${version} reports another version.`);
    }
  }

  async #start(version: string): Promise<void> {
    await Deno.writeTextFile(
      `${this.dataDir}/userdata/settings.json`,
      JSON.stringify({
        workflowsEnabled: true,
        // An agent that cannot start, so every turn fails in the same way.
        providerInstances: {
          codex: {
            driver: "codex",
            config: { binaryPath: `${this.#root}/no-agent` },
          },
        },
      }),
    );
    const log = await Deno.open(`${this.#root}/server.log`, {
      create: true,
      write: true,
    });
    this.#server = spawn(this.#node, {
      args: [
        this.#launcher,
        "serve",
        "--host=127.0.0.1",
        `--port=${this.#port}`,
        `--base-dir=${this.dataDir}`,
      ],
      cwd: this.workDir,
      env: this.#env,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    });
    void pipeBestEffort(this.#server.stdout, log.writable);
    let exited: number | undefined;
    this.#server.status.then(({ code }) => exited = code);

    const environment = await until("T3 Code to start", async () => {
      if (exited !== undefined) {
        throw new Error(`t3@${version} exited with ${exited} while starting.`);
      }
      const path = `${this.origin}/.well-known/t3/environment`;
      const reply = await fetch(path, { signal: AbortSignal.timeout(5_000) })
        .then((response) => response.json(), () => undefined);
      return reply?.environmentId === undefined ? undefined : reply;
    }, START_MS);
    // Proof that the answer came from this data folder, not from a T3 Code
    // that was already running.
    const stored = await readTextIfPresent(
      `${this.dataDir}/userdata/environment-id`,
    );
    if (stored.trim() !== environment.environmentId) {
      throw new Error(
        "The server that answered does not use the temporary data folder.",
      );
    }
    if (environment.serverVersion !== version) {
      throw new Error(`The server is not version ${version}.`);
    }
  }

  /** Stop what this check started, and nothing else, then remove its files. */
  async #remove(): Promise<void> {
    const server = this.#server;
    for (const child of running) {
      if (child !== server) signalGroup(child, "SIGKILL");
    }
    if (server) {
      signalGroup(server, "SIGTERM");
      const timer = setTimeout(() => signalGroup(server, "SIGKILL"), STOP_MS);
      await server.status;
      clearTimeout(timer);
      // Whatever outlived the launcher.
      signalGroup(server, "SIGKILL");
    }
    await Deno.remove(this.#root, { recursive: true });
  }
}
