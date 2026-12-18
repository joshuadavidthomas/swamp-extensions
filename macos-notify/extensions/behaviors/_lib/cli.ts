// SPDX-License-Identifier: MIT
/** Runs osascript with bounded time and output. @module */
import { readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import { NotifyCommandError, NotifyTransportError } from "./errors.ts";

/** macOS's bundled AppleScript runner on a default install. */
export const OSASCRIPT_BINARY = "/usr/bin/osascript";

/** One `osascript` invocation. */
export interface CliRequest {
  bin: string;
  args: string[];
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

/** Settings shared by every command of one behavior instance. */
export interface NotifyOptions {
  binary: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  run?: CliRunner;
}

function spawn({ bin, args }: CliRequest): Deno.ChildProcess {
  try {
    // swamp-quality-ignore deno-command: osascript is the only local interface; arguments are passed as an array, without a shell
    return new Deno.Command(bin, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (cause) {
    throw new NotifyTransportError(
      `Could not run ${bin}. Install macOS's osascript or set binary to its path.`,
      { cause },
    );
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
    { ...request, label: "osascript" },
    async (signal) => {
      const child = spawn(request);
      const stop = () => terminate(child);
      signal.addEventListener("abort", stop, { once: true });
      const read = (stream: ReadableStream<Uint8Array>) =>
        readText(stream, request.maxOutputBytes, "osascript output");
      try {
        const [stdout, stderr, status] = await Promise.all([
          read(child.stdout),
          read(child.stderr),
          child.status,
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

/** Build and run one osascript invocation with the behavior's shared settings. */
export async function runOsascript(
  options: NotifyOptions,
  args: string[],
): Promise<CliResult> {
  const run = options.run ?? runCli;
  return await run({
    bin: options.binary,
    args,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    signal: options.signal,
  });
}

/** Throw the failure a command reported through its exit code. */
export function assertSuccess(label: string, result: CliResult): void {
  if (result.code === 0) return;
  throw new NotifyCommandError(
    label,
    result.code,
    result.stderr.trim().slice(-2_000) || "The command gave no detail.",
  );
}
