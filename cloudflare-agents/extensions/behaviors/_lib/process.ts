// SPDX-License-Identifier: MIT
/** Runs one program with arguments, never through a shell. @module */
import { spawn } from "node:child_process";
import { CloudflareAgentsError } from "./errors.ts";

/** Most of each output stream that is kept, its end. */
const MAX_OUTPUT_CHARS = 4_000_000;
/** How long a cancelled program has to stop before it is killed. */
const STOP_TIMEOUT_MS = 5_000;

/** A program to run. `env` is all it gets: nothing is inherited. */
export interface Command {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
}

/** What a finished program left. */
export interface CommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a program to its end. A cancelled one is stopped together with every
 * program it started, such as a container build, before this rejects.
 */
export async function runCommand(
  { file, args, cwd, env, signal }: Command,
): Promise<CommandOutput> {
  signal.throwIfAborted();
  const child = spawn(file, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    // A process group of its own, so all of it can be stopped.
    detached: true,
  });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8");
    child[name].on("data", (chunk: string) => {
      output[name] = (output[name] + chunk).slice(-MAX_OUTPUT_CHARS);
    });
  }
  const kill = (name: "SIGTERM" | "SIGKILL") => {
    if (child.pid === undefined) return;
    try {
      Deno.kill(-child.pid, name);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    kill("SIGTERM");
    timer = setTimeout(() => kill("SIGKILL"), STOP_TIMEOUT_MS);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    signal.throwIfAborted();
    return { code, ...output };
  } catch (error) {
    signal.throwIfAborted();
    throw new CloudflareAgentsError(
      `Could not start ${file}: ${
        error instanceof Error ? error.message : String(error)
      }. Deploying needs Node.js 22.19 or newer with npm on PATH.`,
    );
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
  }
}
