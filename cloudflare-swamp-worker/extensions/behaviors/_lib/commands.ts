// SPDX-License-Identifier: MIT
/** Runs programs without a shell and with nothing of this process's own. @module */
import type { BehaviorContext } from "./context.ts";
import { CommandError } from "./errors.ts";

/** How long a canceled program has to end before it is killed. */
const KILL_AFTER_MS = 2_000;
const MAX_MESSAGE_LENGTH = 2_000;

/** One program to run. */
export interface Command {
  program: string;
  args: string[];
  cwd?: string;
  /** All of its environment. */
  env: Record<string, string>;
  /** Values to keep out of the log and out of errors. */
  secrets?: (string | undefined)[];
  /** Log what it prints while it runs. */
  log?: boolean;
  /** Return stderr with stdout, for programs that report there. */
  captureStderr?: boolean;
}

/** Runs a program and returns its output. Tests replace it. */
export type Run = (command: Command, ctx: BehaviorContext) => Promise<string>;

async function readLines(
  stream: ReadableStream<Uint8Array<ArrayBuffer>>,
  onLine: (line: string) => void,
): Promise<string> {
  let text = "", rest = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop() ?? "";
    lines.forEach(onLine);
  }
  if (rest) onLine(rest);
  return text;
}

/** Run a program; a canceled method ends it with everything it started. */
export const run: Run = async (command, { signal, logger }) => {
  const {
    program,
    args,
    cwd,
    env,
    secrets = [],
    log = false,
    captureStderr = false,
  } = command;
  const clean = (text: string) =>
    secrets.filter((secret) => secret !== undefined)
      .reduce((all, secret) => all.replaceAll(secret, "[redacted]"), text);
  const onLine = (line: string) => {
    if (log && line.trim()) logger.info("{line}", { line: clean(line) });
  };
  signal.throwIfAborted();
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: deploy must run cf, npm, node and docker without a shell; README documents them
    child = new Deno.Command(program, {
      args,
      cwd,
      env,
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      // Leads its own group, so that its children can be ended with it.
      detached: true,
    }).spawn();
  } catch (error) {
    throw new CommandError(
      error instanceof Deno.errors.NotFound
        ? `${program} is not installed here, or not on the PATH.`
        : `Could not run ${program}: ${String(error)}`,
    );
  }
  const kill = (name: Deno.Signal) => {
    try {
      Deno.kill(-child.pid, name);
    } catch {
      // It has ended.
    }
  };
  const groupAlive = () => {
    try {
      Deno.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return !(error instanceof Deno.errors.NotFound);
    }
  };
  const waitGone = async () => {
    const deadline = performance.now() + KILL_AFTER_MS;
    while (groupAlive()) {
      // A process stuck in the kernel ignores even SIGKILL: stop waiting.
      if (performance.now() >= deadline + 5 * KILL_AFTER_MS) return;
      if (performance.now() >= deadline) kill("SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  let stopping: Promise<void> | undefined;
  const cancel = () => {
    kill("SIGTERM");
    stopping = waitGone();
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const [stdout, stderr, { code }] = await Promise.all([
      readLines(child.stdout, onLine),
      readLines(child.stderr, onLine),
      child.status,
    ]);
    if (signal.aborted) {
      if (!stopping) cancel();
      await stopping;
    }
    signal.throwIfAborted();
    if (code !== 0) {
      // The last words of a program are the ones that say what is wrong.
      const said = clean(`${stdout}\n${stderr}`).trim();
      throw new CommandError(
        clean(
          `${program} ${
            args.slice(0, 2).join(" ")
          } failed with exit code ${code}: ${said.slice(-MAX_MESSAGE_LENGTH)}`,
        ),
      );
    }
    return captureStderr ? `${stdout}\n${stderr}` : stdout;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (stopping) await stopping;
  }
};
