// SPDX-License-Identifier: MIT
/** Runs the local `t3` command with bounded time and output. @module */
import { readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import {
  T3ToolError,
  T3TransportError,
  T3WaitingForInputError,
} from "./errors.ts";

/** Exit code `t3 ... --wait` uses when a run needs an answer. */
export const NEEDS_INPUT_EXIT = 2;

/** One `t3` invocation. */
export interface CliRequest {
  bin: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

/** What the process returned. */
export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Executes a request; injectable for tests. */
export type CliRunner = (request: CliRequest) => Promise<CliResult>;

/** Host lookups used to find the executable. */
export interface CliHost {
  env(name: string): string | undefined;
  exists(path: string): Promise<boolean>;
}

const localHost: CliHost = {
  env: (name) => Deno.env.get(name),
  exists: (path) => Deno.stat(path).then((info) => info.isFile, () => false),
};

/** Find `t3`: the configured path, `T3_BIN`, `~/.local/bin/t3`, then `PATH`. */
export async function resolveT3Bin(
  configured?: string,
  host: CliHost = localHost,
): Promise<string> {
  const chosen = configured || host.env("T3_BIN");
  if (chosen) return chosen;
  const installed = `${host.env("HOME") ?? ""}/.local/bin/t3`;
  return await host.exists(installed) ? installed : "t3";
}

function spawn({ bin, args, cwd }: CliRequest): Deno.ChildProcess {
  try {
    // swamp-quality-ignore deno-command: t3 is the only local interface; arguments are passed as an array, without a shell
    return new Deno.Command(bin, {
      args,
      cwd,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (cause) {
    throw new T3TransportError(
      `Could not run ${bin}. Install T3 Code or set t3Bin.`,
      undefined,
      { cause },
    );
  }
}

async function writeInput(
  child: Deno.ChildProcess,
  text = "",
): Promise<void> {
  // A command that fails early closes its input; its exit code says why.
  try {
    await new Response(text).body!.pipeTo(child.stdin);
  } catch (error) {
    if (
      !(error instanceof Deno.errors.BrokenPipe) &&
      !(error instanceof Deno.errors.BadResource)
    ) {
      throw error;
    }
  }
}

/** Stop a process, forcing it if it ignores the request. */
function terminate(child: Deno.ChildProcess): void {
  const kill = (signal: Deno.Signal) => {
    try {
      child.kill(signal);
    } catch {
      // It has already exited.
    }
  };
  kill("SIGTERM");
  const timer = setTimeout(() => kill("SIGKILL"), 2_000);
  child.status.finally(() => clearTimeout(timer));
}

/** Run a command to completion, killing it on timeout or cancellation. */
export const runCli: CliRunner = (request) =>
  withDeadline(
    { ...request, label: `t3 ${request.args.slice(0, 2).join(" ")}` },
    async (signal) => {
      const child = spawn(request);
      const stop = () => terminate(child);
      signal.addEventListener("abort", stop, { once: true });
      const read = (stream: ReadableStream<Uint8Array>) =>
        readText(stream, request.maxOutputBytes, "t3 output");
      try {
        const [stdout, stderr, status] = await Promise.all([
          read(child.stdout),
          read(child.stderr),
          child.status,
          writeInput(child, request.stdin),
        ]);
        return { code: status.code, stdout, stderr };
      } catch (error) {
        stop();
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  );

/** Settings shared by every command of one client. */
export interface CliOptions {
  t3Bin?: string;
  baseDir?: string;
  cwd?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  run?: CliRunner;
}

/** Arguments for one command, in the order `t3` expects them. */
export interface CliCommand {
  command: string[];
  flags?: string[];
  positional?: string[];
  stdin?: string;
  timeoutMs?: number;
}

/** Build and run a command with the client's shared settings. */
export async function execute(
  options: CliOptions,
  { command, flags = [], positional = [], stdin, timeoutMs }: CliCommand,
): Promise<CliResult> {
  const { run = runCli, baseDir, cwd, signal } = options;
  return await run({
    bin: await resolveT3Bin(options.t3Bin),
    args: [
      ...command,
      ...(baseDir ? [`--base-dir=${baseDir}`] : []),
      ...flags,
      // Everything after `--` is data, even when it starts with a dash.
      ...(positional.length ? ["--", ...positional] : []),
    ],
    stdin,
    cwd,
    signal,
    timeoutMs: timeoutMs ?? options.timeoutMs,
    maxOutputBytes: options.maxResponseBytes,
  });
}

/** Throw the failure a command reported through its exit code. */
export function assertSuccess(label: string, result: CliResult): void {
  if (result.code === 0) return;
  throw new T3ToolError(
    label,
    `exit_${result.code}`,
    result.stderr.trim().slice(-2_000) || "The command gave no detail.",
  );
}

/** Parse a command's JSON output. */
export function parseOutput(label: string, { stdout }: CliResult): unknown {
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new T3TransportError(
      `${label} did not print JSON. Update t3 to match the server.`,
      undefined,
      { cause },
    );
  }
}

/** Parse `--wait` output, which carries the outcome even on exit 1 or 2. */
export function parseWaitOutput(
  label: string,
  threadId: string,
  result: CliResult,
): unknown {
  if (result.stdout.trim() !== "") return parseOutput(label, result);
  if (result.code === NEEDS_INPUT_EXIT) {
    throw new T3WaitingForInputError(threadId);
  }
  assertSuccess(label, result);
  return parseOutput(label, result);
}
