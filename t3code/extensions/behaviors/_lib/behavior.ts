// SPDX-License-Identifier: MIT
/** Method plumbing shared by every T3 Code behavior. @module */
import type { z } from "npm:zod@4";
import { createClient, type T3Client, type WaitOptions } from "./client.ts";
import { T3CodeError, T3WaitingForInputError } from "./errors.ts";
import type { LaunchRequest, SendRequest } from "./launch.ts";
import type { Connection, JsonRecord, RunOutcome } from "./schemas.ts";

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** The parts of Swamp's method context these behaviors use. */
export interface BehaviorContext<G extends Connection = Connection> {
  globalArgs: G;
  repoDir: string;
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: Record<string, string>): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  createFileWriter(
    spec: string,
    name: string,
  ): { writeText(text: string): Promise<DataHandle> };
  readResource?(name: string): Promise<JsonRecord | null>;
  deleteResource?(name: string): Promise<void>;
  /** Test seam that replaces the configured connection. */
  t3Client?: T3Client;
}

/** Waiting and failure choices shared by methods that start work. */
export interface RunPolicy {
  wait: boolean;
  waitTimeoutMs: number;
  failOnQuestion: boolean;
}

/** Current time in the format stored records use. */
export const now = (): string => new Date().toISOString();

/** Run one method against T3 Code and report the records it stores. */
export async function withClient(
  ctx: BehaviorContext,
  action: string,
  run: (client: T3Client) => Promise<DataHandle | DataHandle[]>,
): Promise<MethodResult> {
  ctx.logger.info("T3 Code: starting {action}", { action });
  const client = ctx.t3Client ??
    createClient(ctx.globalArgs, { signal: ctx.signal, cwd: ctx.repoDir });
  try {
    const handles = [await run(client)].flat();
    ctx.logger.info("T3 Code: finished {action}", { action });
    return { dataHandles: handles };
  } finally {
    await client.close();
  }
}

/** Build a method that calls one tool and stores what it returns. */
export function callAndStore<S extends z.ZodType, A extends object>(
  tool: string,
  schema: S,
  store: (
    ctx: BehaviorContext,
    result: z.output<S>,
    args: A,
  ) => Promise<DataHandle | DataHandle[]>,
) {
  return (
    args: A,
    ctx: BehaviorContext,
  ): Promise<MethodResult> =>
    withClient(
      ctx,
      tool,
      async (client) =>
        await store(ctx, await client.call(tool, args, schema), args),
    );
}

/** Start a run and, if asked, follow it; every known state is saved first. */
export function followRun(
  client: T3Client,
  tool: "t3_thread_launch",
  args: LaunchRequest,
  policy: RunPolicy,
  save: (run: RunOutcome) => Promise<DataHandle>,
): Promise<{ run: RunOutcome; handle: DataHandle }>;
export function followRun(
  client: T3Client,
  tool: "t3_thread_send",
  args: SendRequest,
  policy: RunPolicy,
  save: (run: RunOutcome) => Promise<DataHandle>,
): Promise<{ run: RunOutcome; handle: DataHandle }>;
export async function followRun(
  client: T3Client,
  tool: "t3_thread_launch" | "t3_thread_send",
  args: LaunchRequest | SendRequest,
  policy: RunPolicy,
  save: (run: RunOutcome) => Promise<DataHandle>,
): Promise<{ run: RunOutcome; handle: DataHandle }> {
  const wait: WaitOptions = { timeoutMs: policy.waitTimeoutMs };
  if (args.outputSchema !== undefined) wait.untilOutput = true;
  const blocking = policy.wait
    ? await client.sendBlocking(tool, args, wait)
    : undefined;
  if (blocking) return { run: blocking, handle: await save(blocking) };
  const started = "threadId" in args
    ? await client.send(args)
    : await client.launch(args);
  // Saved before waiting, so a failed wait never loses the thread.
  const handle = await save(started);
  if (!policy.wait) return { run: started, handle };
  const run = await client.waitForRun(started, wait);
  return { run, handle: await save(run) };
}

/** Throw when a followed run did not reach an acceptable state. */
export function assertRun(
  run: RunOutcome,
  { wait, failOnQuestion }: Pick<RunPolicy, "wait" | "failOnQuestion">,
): void {
  if (!wait) return;
  if (run.waitingForAnswer) {
    if (failOnQuestion) {
      throw new T3WaitingForInputError(run.threadId, run.link);
    }
    return;
  }
  const where = run.link ?? run.threadId;
  if (run.timedOut) {
    throw new T3CodeError(
      `Thread ${where} was still ${run.status} when the wait ended. It keeps running.`,
    );
  }
  if (run.status !== "completed" && run.status !== "idle") {
    throw new T3CodeError(
      `Thread ${where} ended as ${run.status}. ${run.error ?? ""}`.trim(),
    );
  }
}
