// SPDX-License-Identifier: MIT
/**
 * Runs `git` without a shell, and without the environment it was started in.
 *
 * Git is used in two ways that must not mix. Reading the user's checkout needs
 * the user's configuration, because it says what is ignored and how lines end.
 * Talking to a server must not use it, because it can rewrite URLs, add
 * credentials, and run programs.
 *
 * @module
 */
import { CheckoutError, GitError, OutputLimitError } from "./errors.ts";
import { clean } from "./text.ts";

/** Environment variables. */
export type Environment = Record<string, string>;

/** One configuration setting. */
export type Setting = readonly [key: string, value: string];

const MAX_OUTPUT_BYTES = 67_108_864;
const MAX_STDERR_BYTES = 65_536;
/** Time Git gets to stop by itself after a cancellation. */
const KILL_AFTER_MS = 1_500;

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
export interface RunOptions {
  stdin?: string;
  /** Exit codes that are an answer, not a failure. */
  allow?: readonly number[];
  maxBytes?: number;
}

/** What a command wrote. */
export interface Output {
  code: number;
  stdout: Uint8Array;
}

/** Runs `git` in one directory with one environment. */
export class Git {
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

  /** Run a command and return its bytes. */
  async run(args: string[], options: RunOptions = {}): Promise<Output> {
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
      return { code, stdout };
    } finally {
      this.signal.removeEventListener("abort", stop);
      clearTimeout(force);
    }
  }

  /** Run a command and return its text. */
  async text(args: string[], options?: RunOptions): Promise<string> {
    return decode((await this.run(args, options)).stdout);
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
export async function gitForRemote(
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

/** Make an empty bare repository that takes nothing from the user's setup. */
export async function initRepository(
  parent: string,
  signal: AbortSignal,
): Promise<string> {
  await Git.isolated(parent, signal).run([
    "init",
    "--quiet",
    "--bare",
    "--template=",
    "--object-format=sha1",
    "transfer.git",
  ]);
  return `${parent}/transfer.git`;
}
