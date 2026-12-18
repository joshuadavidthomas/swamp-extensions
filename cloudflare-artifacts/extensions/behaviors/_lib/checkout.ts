// SPDX-License-Identifier: MIT
/**
 * Copies a local checkout's files into one commit in a temporary repository,
 * and pushes that commit with a short-lived token.
 *
 * The checkout is only read. Git lists its files with the user's configuration,
 * so `.gitignore` and the like still decide which files exist. The commit is
 * built in a temporary bare repository with a temporary index, so the local
 * repository's history and index are never changed.
 *
 * @module
 */
import { isAbsolute } from "node:path";
import { CheckoutError, GitError, OutputLimitError } from "./errors.ts";
import { pause } from "./pause.ts";
import { looksSecret } from "./secrets.ts";
import { clean, some } from "./text.ts";

// Cloudflare's limits: https://developers.cloudflare.com/artifacts/platform/limits/
/** Largest file that Artifacts takes. */
export const MAX_FILE_BYTES = 33_554_432;
/** Largest push that Artifacts takes. */
export const MAX_PACK_BYTES = 67_108_864;
/** Most files, folders, and commits in one push. */
export const MAX_OBJECTS = 50_000;

/** Environment variables. */
type Environment = Record<string, string>;
/** One configuration setting. */
type Setting = readonly [key: string, value: string];

const MAX_OUTPUT_BYTES = 67_108_864;
const MAX_STDERR_BYTES = 65_536;
/** Time Git gets to stop by itself after a cancellation. */
const KILL_AFTER_MS = 1_500;
const ATTEMPTS = 3;
const TEMPORARY =
  /error: (429|5\d\d)\b|HTTP (429|5\d\d)\b|could not resolve|couldn't connect|failed to connect|connection (was )?(reset|refused|timed out)|timed out|hung up|early EOF|RPC failed/i;

const COMMON = ["PATH", "TMPDIR"];
const USER = [
  "HOME",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
];
const NETWORK = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NIX_SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
];

/** The user's network settings that are needed to reach a server at all. */
const NETWORK_SETTINGS = new Set([
  "http.proxy",
  "http.sslbackend",
  "http.sslcainfo",
  "http.sslcapath",
]);

/** Nothing Git starts by itself, and nothing that asks. */
const QUIET = {
  LC_ALL: "C",
  GIT_ASKPASS: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
} satisfies Environment;
const PASSIVE: readonly Setting[] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

function inherit(names: readonly string[]): Environment {
  return Object.fromEntries(names.flatMap((name) => {
    const value = Deno.env.get(name);
    return value === undefined ? [] : [[name, value]];
  }));
}

/** Settings as environment variables, which other users cannot read. */
function settingsEnv(settings: readonly Setting[]): Environment {
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ]);
}

/** Options for one command. */
interface RunOptions {
  stdin?: string;
  /** Exit codes that are an answer, not a failure. */
  allow?: readonly number[];
  maxBytes?: number;
}

/** Runs `git` in one directory with one environment. */
class Git {
  private constructor(
    private readonly cwd: string,
    private readonly env: Environment,
    private readonly signal: AbortSignal,
    private readonly secrets: readonly string[] = [],
  ) {}

  /** Git with the user's configuration, for the user's checkout. */
  static forCheckout(
    cwd: string,
    signal: AbortSignal,
    env: Environment = {},
    settings: readonly Setting[] = [],
  ): Git {
    return new Git(cwd, {
      ...inherit([...COMMON, ...USER]),
      ...QUIET,
      ...settingsEnv([...PASSIVE, ...settings]),
      ...env,
    }, signal);
  }

  /** Git with no configuration but the given, for our own repository. */
  static isolated(
    cwd: string,
    signal: AbortSignal,
    { settings = [], env = {}, secrets = [] }: {
      settings?: readonly Setting[];
      env?: Environment;
      /** Removed from error messages. */
      secrets?: readonly string[];
    } = {},
  ): Git {
    return new Git(
      cwd,
      {
        ...inherit([...COMMON, ...NETWORK]),
        ...QUIET,
        // Also hides ~/.netrc.
        HOME: cwd,
        GIT_ATTR_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        ...settingsEnv([...PASSIVE, ...settings]),
        ...env,
      },
      signal,
      secrets,
    );
  }

  /** Run a command and return what it wrote. */
  async run(args: string[], options: RunOptions = {}): Promise<Uint8Array> {
    const { stdin, allow = [], maxBytes = MAX_OUTPUT_BYTES } = options;
    this.signal.throwIfAborted();
    const child = this.#spawn(args, stdin !== undefined);
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      kill(child, "SIGTERM");
      force = setTimeout(() => kill(child, "SIGKILL"), KILL_AFTER_MS);
    };
    this.signal.addEventListener("abort", stop, { once: true });
    try {
      const [stdout, stderr, { code }] = await Promise.all([
        read(child.stdout, maxBytes, () => kill(child, "SIGKILL")),
        tail(child.stderr, MAX_STDERR_BYTES),
        child.status,
        write(child, stdin),
      ]);
      this.signal.throwIfAborted();
      const name = `git ${args[0]}`;
      if (!stdout) {
        throw new OutputLimitError(
          `${name} wrote more than ${maxBytes} bytes.`,
        );
      }
      if (code !== 0 && !allow.includes(code)) {
        const message = clean(stderr, this.secrets);
        throw new GitError(
          code,
          message,
          `${name} failed (exit ${code}): ${message || "no message"}`,
        );
      }
      return stdout;
    } finally {
      this.signal.removeEventListener("abort", stop);
      clearTimeout(force);
    }
  }

  /** Run a command and return its text. */
  async text(args: string[], options?: RunOptions): Promise<string> {
    return decode(await this.run(args, options));
  }

  /** Run a command that ends every item with a NUL byte. */
  async list(args: string[], options?: RunOptions): Promise<string[]> {
    const items = (await this.text(args, options)).split("\0");
    items.pop();
    return items;
  }

  #spawn(args: string[], hasStdin: boolean): Deno.ChildProcess {
    try {
      // swamp-quality-ignore deno-command: Git has no other interface; arguments are passed as an array, without a shell
      return new Deno.Command("git", {
        args,
        cwd: this.cwd,
        env: this.env,
        clearEnv: true,
        // Its own process group, so that its helpers can be stopped with it.
        detached: true,
        stdin: hasStdin ? "piped" : "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      throw new CheckoutError("Could not start git. Is it installed?");
    }
  }
}

function kill(child: Deno.ChildProcess, signal: Deno.Signal): void {
  try {
    Deno.kill(-child.pid, signal);
  } catch {
    // It has already ended.
  }
}

async function write(child: Deno.ChildProcess, text?: string): Promise<void> {
  if (text === undefined) return;
  try {
    await new Blob([text]).stream().pipeTo(child.stdin);
  } catch {
    // It stopped reading; its exit code says why.
  }
}

/** Read everything; undefined when there is more than allowed. */
async function read(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  most: number,
  stop: () => void,
): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size <= most) chunks.push(chunk);
    else stop();
  }
  return size > most ? undefined : await new Blob(chunks).bytes();
}

/** Read everything, but keep only the end. */
async function tail(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  most: number,
): Promise<string> {
  let kept = new Uint8Array();
  for await (const chunk of stream) {
    const joined = new Uint8Array(kept.length + chunk.length);
    joined.set(kept);
    joined.set(chunk, kept.length);
    kept = joined.slice(-most);
  }
  return new TextDecoder().decode(kept);
}

/**
 * Decode UTF-8 and refuse anything else. File names pass through here, and a
 * name that came back changed would name another file.
 */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes);
  } catch {
    throw new CheckoutError(
      "A file name is not valid UTF-8. Rename the file first.",
    );
  }
}

/** Git that can reach one remote, with a token for nothing else. */
async function gitForRemote(
  cwd: string,
  remote: string,
  token: string,
  signal: AbortSignal,
): Promise<Git> {
  const settings = await Git.forCheckout(cwd, signal)
    .list(["config", "-z", "--get-urlmatch", "http", remote], { allow: [1] });
  const network = settings.map((setting): Setting => {
    const end = setting.indexOf("\n");
    return [setting.slice(0, end), setting.slice(end + 1)];
  }).filter(([key]) => NETWORK_SETTINGS.has(key.toLowerCase()));
  const scheme = new URL(remote).protocol.slice(0, -1);
  const own: Setting[] = [
    ...network,
    ["credential.helper", ""],
    ["http.extraHeader", `Authorization: Bearer ${token}`],
    // Git would send the header to the new address too.
    ["http.followRedirects", "false"],
    ["http.lowSpeedLimit", "1"],
    ["http.lowSpeedTime", "60"],
    ["protocol.allow", "never"],
    [`protocol.${scheme}.allow`, "always"],
    ["transfer.fsckObjects", "true"],
  ];
  return Git.isolated(cwd, signal, { settings: own, secrets: [token] });
}

/** A remote and the token for it. */
export interface Remote {
  url: string;
  token: string;
}

/** Run a Git command again when it failed for a passing reason. */
async function retry<T>(
  signal: AbortSignal,
  command: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1;; attempt++) {
    try {
      return await command();
    } catch (error) {
      const passing = error instanceof GitError && TEMPORARY.test(error.stderr);
      if (!passing || attempt === ATTEMPTS) throw error;
      await pause(1_000 * attempt, signal);
    }
  }
}

/** Push one commit to a branch. */
export async function pushCommit(
  { repoDir, remote, commit, branch, signal }: {
    /** Our temporary bare repository. */
    repoDir: string;
    remote: Remote;
    commit: string;
    branch: string;
    signal: AbortSignal;
  },
): Promise<void> {
  const git = await gitForRemote(repoDir, remote.url, remote.token, signal);
  await retry(signal, () =>
    git.run([
      "push",
      "--quiet",
      "--no-verify",
      "--no-signed",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      remote.url,
      `${commit}:refs/heads/${branch}`,
    ]));
}

/** What to take from a checkout. */
export interface CheckoutOptions {
  path: string;
  /** Files and folders to leave out, relative to `path`. */
  exclude: readonly string[];
  /** Files that may be sent although their names look like secrets. */
  allowSecretFiles: readonly string[];
  /** An empty folder that the caller deletes. */
  workDir: string;
  signal: AbortSignal;
}

/** One commit of a checkout's files, in a temporary repository. */
export interface CheckoutCommit {
  repoDir: string;
  commit: string;
  path: string;
  files: string[];
  bytes: number;
  packBytes: number;
  excluded: string[];
  allowedSecretFiles: string[];
}

/** Copy the files of a checkout into one root commit. */
export async function createCommit(
  options: CheckoutOptions,
): Promise<CheckoutCommit> {
  const { workDir, signal } = options;
  const top = await findTop(options.path, signal);
  const listed = await Git.forCheckout(top, signal)
    .list(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const isLeftOut = matcher(options.exclude);
  const files: string[] = [];
  const excluded: string[] = [];
  let bytes = 0;
  const seen = new Set<string>();
  for (const path of listed) {
    if (path.endsWith("/") || seen.has(path)) continue;
    seen.add(path);
    const info = await lstat(`${top}/${path}`);
    // A tracked file that is no longer on disk is left out.
    if (!info || info.isDirectory) continue;
    if (!info.isFile && !info.isSymlink) continue;
    if (isLeftOut(path)) {
      excluded.push(path);
      continue;
    }
    if (info.isFile && info.size > MAX_FILE_BYTES) {
      throw new CheckoutError(
        `These files are larger than the ${MAX_FILE_BYTES} bytes that Artifacts takes: ${
          some([path])
        }. Nothing was sent. Leave them out with exclude.`,
      );
    }
    files.push(path);
    bytes += info.size;
  }

  const secret = files.filter(looksSecret);
  const allowed = matcher(options.allowSecretFiles);
  const refused = secret.filter((path) => !allowed(path));
  if (refused.length) {
    throw new CheckoutError(
      `The names of these files look like secrets: ${
        some(refused)
      }. Nothing was sent. Leave them out with exclude, or send them with allowSecretFiles.`,
    );
  }

  const repoDir = `${workDir}/snapshot.git`;
  await Git.isolated(workDir, signal).run([
    "init",
    "--quiet",
    "--bare",
    "--template=",
    "--object-format=sha1",
    repoDir,
  ]);
  const git = Git.isolated(workDir, signal, {
    settings: [
      ["user.name", "Swamp"],
      ["user.email", "swamp@localhost"],
      ["core.safecrlf", "false"],
    ],
    env: {
      GIT_DIR: repoDir,
      GIT_WORK_TREE: top,
      GIT_INDEX_FILE: `${workDir}/index`,
    },
  });
  await git.run(["read-tree", "--empty"]);
  if (files.length) {
    await git.run(
      ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
      { stdin: joined(files) },
    );
  }
  const tree = (await git.text(["write-tree"])).trim();
  const commit = (await git.text(["commit-tree", tree, "-F", "-"], {
    // The id keeps two snapshots of the same files apart.
    stdin: `Snapshot of a checkout\n\nSnapshot-Id: ${crypto.randomUUID()}\n`,
  })).trim();
  const packBytes = await checkPack(git, repoDir, commit);
  return {
    repoDir,
    commit,
    path: top,
    files,
    bytes,
    packBytes,
    excluded,
    allowedSecretFiles: secret,
  };
}

/** Check the commit's objects and pack against Artifacts' limits. */
async function checkPack(
  git: Git,
  repoDir: string,
  commit: string,
): Promise<number> {
  // Count first: packing tens of thousands of objects just to refuse them is
  // slow, and the count alone says whether they fit.
  const objects = (await git.text([
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname)",
  ])).split("\n").filter(Boolean).length;
  if (objects > MAX_OBJECTS) {
    throw new CheckoutError(
      `The files and folders are ${objects} Git objects, and Artifacts takes ${MAX_OBJECTS} in one push. Leave some out with exclude.`,
    );
  }
  const id = (await git.text(
    ["pack-objects", "--revs", "--quiet", `${repoDir}/objects/pack/pack`],
    { stdin: `${commit}\n` },
  )).trim();
  const file = `${repoDir}/objects/pack/pack-${id}.pack`;
  const { size } = await Deno.stat(file);
  if (size > MAX_PACK_BYTES) {
    throw new CheckoutError(
      `The files are ${size} bytes when packed, and Artifacts takes ${MAX_PACK_BYTES} in one push. Leave some out with exclude.`,
    );
  }
  return size;
}

/** Find the checkout whose top folder is `path`. */
async function findTop(path: string, signal: AbortSignal): Promise<string> {
  if (!isAbsolute(path)) {
    throw new CheckoutError(`path must be absolute, not "${path}".`);
  }
  let real: string;
  try {
    real = await Deno.realPath(path);
    if (!(await Deno.stat(real)).isDirectory) throw new Error();
  } catch {
    throw new CheckoutError(`There is no directory "${path}".`);
  }
  const lines = (await Git.forCheckout(real, signal).text([
    "rev-parse",
    "--path-format=absolute",
    "--show-object-format",
    "--show-toplevel",
  ])).trimEnd().split("\n");
  if (lines.length !== 2) {
    throw new CheckoutError("The path of the directory has a line break.");
  }
  const [format, top] = lines;
  if (format !== "sha1") {
    throw new CheckoutError(
      `The repository uses ${format} object ids. Artifacts supports only sha1.`,
    );
  }
  if (await Deno.realPath(top) !== real) {
    throw new CheckoutError(
      `"${path}" is a folder inside the Git checkout "${top}". Give the checkout's top folder.`,
    );
  }
  return top;
}

/** Test whether a path is, or is inside, one of the given files or folders. */
function matcher(items: readonly string[]): (path: string) => boolean {
  const wanted = new Set(
    items.map((item) => item.replace(/^\.\//, "").replace(/\/+$/, "")),
  );
  return (path) => {
    let part = path;
    while (part) {
      if (wanted.has(part)) return true;
      part = part.slice(0, Math.max(0, part.lastIndexOf("/")));
    }
    return false;
  };
}

const joined = (paths: readonly string[]) =>
  paths.map((path) => `${path}\0`).join("");

async function lstat(path: string): Promise<Deno.FileInfo | undefined> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) return undefined;
    throw error;
  }
}
