// SPDX-License-Identifier: MIT
/** Runs one macOS command (osascript, screencapture, sips) with bounded time and output. @module */
import { readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import { ScreenCommandError, ScreenTransportError } from "./errors.ts";

/** One command invocation. */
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

/** `osascript`, which lists windows and reads the Screen Recording grant. */
export const OSASCRIPT = "/usr/bin/osascript";
/** `screencapture`, which saves one window to a file. */
export const SCREENCAPTURE = "/usr/sbin/screencapture";
/** `sips`, which shrinks and converts images. */
export const SIPS = "/usr/bin/sips";

/** Limits for the short commands this extension runs. */
export const COMMAND_TIMEOUT_MS = 20_000;
/** Largest output accepted from one command. */
export const MAX_OUTPUT_BYTES = 1_048_576;

function spawn({ bin, args }: CliRequest): Deno.ChildProcess {
  try {
    // swamp-quality-ignore deno-command: macOS's own capture tools are the only local interface; arguments are passed as an array, without a shell
    return new Deno.Command(bin, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (cause) {
    throw new ScreenTransportError(`Could not run ${bin}.`, { cause });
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
    { ...request, label: request.bin },
    async (signal) => {
      const child = spawn(request);
      const stop = () => terminate(child);
      signal.addEventListener("abort", stop, { once: true });
      const read = (stream: ReadableStream<Uint8Array>) =>
        readText(stream, request.maxOutputBytes, `${request.bin} output`);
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

/** Settings every command of one method call shares. */
export interface CommandSettings {
  signal?: AbortSignal;
  run?: CliRunner;
}

/** Run one command and throw when it exits nonzero. */
export async function runChecked(
  settings: CommandSettings,
  bin: string,
  args: string[],
): Promise<CliResult> {
  const run = settings.run ?? runCli;
  const result = await run({
    bin,
    args,
    timeoutMs: COMMAND_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: settings.signal,
  });
  if (result.code !== 0) {
    throw new ScreenCommandError(
      bin.split("/").pop() ?? bin,
      result.code,
      result.stderr.trim().slice(-2_000) || "The command gave no detail.",
    );
  }
  return result;
}
