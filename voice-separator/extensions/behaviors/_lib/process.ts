// SPDX-License-Identifier: MIT
/**
 * Runs one process with bounded time and output, optionally inside a macOS
 * sandbox with the network denied and under `/usr/bin/time -l` to measure
 * memory. @module
 */
import { readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import { SeparatorTransportError } from "./errors.ts";

/** The macOS sandbox profile every engine runs under: everything but the network. */
export const NETWORK_DENIED_PROFILE =
  "(version 1)(allow default)(deny network*)";
/** The sandbox command. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/** The resource-usage wrapper. */
export const TIME_BINARY = "/usr/bin/time";

/** One process to run. */
export interface ProcessRequest {
  command: string[];
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

/** What the process returned. */
export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Executes a request; injectable for tests. */
export type ProcessRunner = (request: ProcessRequest) => Promise<ProcessResult>;

function spawn({ command, env }: ProcessRequest): Deno.ChildProcess {
  const [bin, ...args] = command;
  try {
    // swamp-quality-ignore deno-command: the engines are local tools; arguments are passed as an array, without a shell
    return new Deno.Command(bin, {
      args,
      env,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (cause) {
    throw new SeparatorTransportError(
      `Could not run ${bin}. Check that it is installed and the path is right.`,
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
export const runProcess: ProcessRunner = (request) =>
  withDeadline(
    {
      ...request,
      label: `${request.command[0].split("/").pop()} ${
        request.command.slice(1, 3).join(" ")
      }`.trim(),
    },
    async (signal) => {
      const child = spawn(request);
      const stop = () => terminate(child);
      signal.addEventListener("abort", stop, { once: true });
      const read = (stream: ReadableStream<Uint8Array>) =>
        readText(stream, request.maxOutputBytes, "process output");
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

/** The command line that runs `command` with the network denied and its memory measured. */
export function sandboxed(command: string[]): string[] {
  return [
    SANDBOX_EXEC,
    "-p",
    NETWORK_DENIED_PROFILE,
    TIME_BINARY,
    "-l",
    ...command,
  ];
}

/** Memory figures from `/usr/bin/time -l`, and the stderr without them. */
export interface MeasuredStderr {
  peakMemoryBytes: number | null;
  maxResidentBytes: number | null;
  stderr: string;
}

const TIME_LINES = [
  /^\s*[\d.]+\s+real\s+[\d.]+\s+user\s+[\d.]+\s+sys\s*$/,
  /^\s*\d+\s+(maximum resident set size|average shared memory size|average unshared data size|average unshared stack size|page reclaims|page faults|swaps|block input operations|block output operations|messages sent|messages received|signals received|voluntary context switches|involuntary context switches|instructions retired|cycles elapsed|peak memory footprint)\s*$/,
];

/** Read the memory figures from stderr and strip `/usr/bin/time`'s lines. */
export function readTimeOutput(stderr: string): MeasuredStderr {
  const figure = (label: string): number | null => {
    const match = stderr.match(new RegExp(`^\\s*(\\d+)\\s+${label}\\s*$`, "m"));
    return match ? Number(match[1]) : null;
  };
  return {
    peakMemoryBytes: figure("peak memory footprint"),
    maxResidentBytes: figure("maximum resident set size"),
    stderr: stderr.split("\n").filter((line) =>
      !TIME_LINES.some((pattern) => pattern.test(line))
    ).join("\n"),
  };
}
