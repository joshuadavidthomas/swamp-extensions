// SPDX-License-Identifier: MIT
/**
 * Operations that work on code: clone, let the agent work, commit, push.
 *
 * Each one is a run of the SDK's `Tasks`, which carries on after the object is
 * stopped at any point. Finished steps are not repeated, and an unfinished step
 * can be: cloning starts over, a commit is made again from the same files, and
 * a push first looks whether the branch already has the commit.
 *
 * @module
 */
import { Tasks, type TaskStep, type TaskStepAttempt } from "agents/tasks";
import {
  ApiError,
  type CodeSource,
  type CodeState,
  type Failure,
} from "./protocol.ts";
import { CodeError, Remote, remoteProblem } from "./remote.ts";
import { TokenStore } from "./tokens.ts";
import type { CodeTarget, CodeWorkspace, CommitResult } from "./workspace.ts";

const PREFIX = "code:";
const PROMPT_PREFIX = "prompt:";

/** Tries at one step. Being stopped in the middle of it counts as one. */
const ATTEMPTS = 5;
const RETRIES = {
  retries: { limit: ATTEMPTS, delay: "1 second", backoff: "exponential" },
} as const;

/** What is stored about one operation. The token is kept apart from it. */
interface CodeRecord extends CodeTarget {
  operationId: string;
  remote: string;
  /** Number of the Task run that works on it: a retry starts the next one. */
  run: number;
  phase: NonNullable<CodeState["phase"]>;
  /** The code is checked out, so the agent may have changed it. */
  cloned?: boolean;
  /** The agent has the prompt. */
  asked?: boolean;
  result?: CommitResult;
  failure?: Failure;
  finished: boolean;
}

type TaskInput = { operationId: string; run: number };

const STEP_OF = {
  cloning: "clone",
  working: "run",
  pushing: "push",
} as const;

/** What these operations need from the agent. */
export interface PromptRunner {
  /** Give the agent a prompt. Safe to repeat. */
  ask(operationId: string, prompt: string): Promise<unknown>;
  /** Resolves once the agent is done with it. */
  settled(operationId: string): Promise<unknown>;
}

export interface CodeRunsOptions {
  storage: DurableObjectStorage;
  env: Pick<Env, "AGENT_TOKEN" | "ALLOW_LOCAL_REMOTES">;
  workspace: () => CodeWorkspace;
  agent: PromptRunner;
}

export class CodeRuns {
  readonly tasks = new Tasks({
    definitions: {
      "code@v1": (input: TaskInput, step: TaskStep) => this.#run(input, step),
    },
    onError: () => this.sweep(),
  });
  readonly #kv: DurableObjectStorage["kv"];
  readonly #tokens: TokenStore;
  /** Reads that wait for an operation to finish. */
  readonly #waiting = new Map<string, Set<() => void>>();
  /** Operations whose Task run is being stored right now. */
  readonly #starting = new Set<string>();

  constructor(private readonly options: CodeRunsOptions) {
    const { storage, env } = options;
    this.#kv = storage.kv;
    this.#tokens = new TokenStore(storage.kv, env.AGENT_TOKEN);
  }

  /** Refuse code this session cannot take now; throws before anything starts. */
  check(operationId: string, { remote }: CodeSource): void {
    const problem = remoteProblem(
      remote,
      this.options.env.ALLOW_LOCAL_REMOTES === "true",
    );
    if (problem) {
      throw new ApiError(
        400,
        "invalid_remote",
        `The app cannot use this code.remote: ${problem}.`,
      );
    }
    for (const other of this.#records()) {
      if (other.operationId === operationId) continue;
      if (!other.finished) {
        throw new ApiError(
          409,
          "session_busy",
          `Operation ${other.operationId} still works on this session's code. Wait for it, or use another session.`,
        );
      }
      if (other.failure && other.cloned) {
        throw new ApiError(
          409,
          "session_busy",
          `Operation ${other.operationId} has changes that were not pushed. Retry it, or use another session.`,
        );
      }
    }
  }

  /**
   * Store an operation and start it, or go on with it if it failed. Sending a
   * running one again only replaces its token.
   *
   * @returns Whether it is new.
   */
  async submit(
    operationId: string,
    { remote, token, commit, branch }: CodeSource,
    prompt: string,
  ): Promise<boolean> {
    if (this.get(operationId)) {
      await this.retry(operationId, token);
      return false;
    }
    const sealed = await this.#tokens.seal(operationId, token);
    // As bytes: a value may be 2 MB, and some strings take two bytes a letter.
    this.#kv.put(PROMPT_PREFIX + operationId, new TextEncoder().encode(prompt));
    this.#tokens.put(operationId, sealed);
    await this.#start({
      operationId,
      remote,
      startCommit: commit,
      branch,
      run: 0,
      phase: "cloning",
      finished: false,
    });
    return true;
  }

  /** Go on with a failed operation, and use this token from now on. */
  async retry(operationId: string, token: string): Promise<void> {
    const sealed = await this.#tokens.seal(operationId, token);
    await this.sweep();
    const record = this.get(operationId);
    if (!record || (record.finished && !record.failure)) return;
    this.#tokens.put(operationId, sealed);
    if (record.finished) await this.#start(record);
  }

  get(operationId: string): CodeRecord | undefined {
    return this.#kv.get<CodeRecord>(PREFIX + operationId);
  }

  /** Wait up to `waitMs` for an operation to finish. */
  async wait(operationId: string, waitMs: number): Promise<void> {
    await this.sweep();
    if (waitMs === 0 || this.get(operationId)?.finished !== false) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const waiting = this.#waiting.get(operationId) ?? new Set();
    this.#waiting.set(operationId, waiting.add(resolve));
    const timer = setTimeout(resolve, waitMs);
    await promise;
    clearTimeout(timer);
    waiting.delete(resolve);
  }

  /**
   * Fail every operation that nothing works on any more: its Task run was never
   * stored, or ended without saying how. This also removes their tokens, so it
   * runs when the object starts, after each alarm, and before each read.
   */
  async sweep(): Promise<void> {
    for (const { operationId, run, finished } of this.#records()) {
      if (finished) continue;
      const task = await this.tasks.get(`${operationId}.${run}`);
      if (task?.status === "pending" || task?.status === "running") continue;
      if (this.#starting.has(operationId)) continue;
      const record = this.get(operationId);
      if (!record || record.finished || record.run !== run) continue;
      this.#finish(operationId, {
        step: STEP_OF[record.phase],
        reason: "interrupted",
        message:
          "The app was stopped in the middle of this and could not go on. Retry to carry on from there.",
      });
    }
  }

  #records(): CodeRecord[] {
    return [...this.#kv.list<CodeRecord>({ prefix: PREFIX })]
      .map(([, record]) => record);
  }

  #update(operationId: string, change: Partial<CodeRecord>): CodeRecord {
    const record = { ...this.get(operationId)!, ...change };
    this.#kv.put(PREFIX + operationId, record);
    return record;
  }

  async #start(record: CodeRecord): Promise<void> {
    const { operationId } = record;
    const run = record.run + 1;
    this.#starting.add(operationId);
    try {
      this.#kv.put<CodeRecord>(PREFIX + operationId, {
        ...record,
        run,
        failure: undefined,
        finished: false,
      });
      await this.tasks.run("code@v1", { operationId, run }, {
        runId: `${operationId}.${run}`,
      });
    } finally {
      this.#starting.delete(operationId);
    }
  }

  #finish(operationId: string, failure: Failure | undefined): void {
    this.#tokens.delete(operationId);
    if (this.get(operationId)?.finished !== false) return;
    this.#update(operationId, { failure, finished: true });
    for (const resolve of this.#waiting.get(operationId) ?? []) resolve();
    this.#waiting.delete(operationId);
  }

  async #run({ operationId, run }: TaskInput, step: TaskStep): Promise<void> {
    const current = this.get(operationId);
    // Stopped after its last write, and perhaps retried since.
    if (!current || current.finished || current.run !== run) return;
    const failure = await this.#work(operationId, step);
    // After a failure the agent's changes are kept for the retry.
    if (!failure || !this.get(operationId)!.cloned) {
      await this.options.workspace().clear().catch((error) =>
        console.warn("Could not delete the code", { operationId, error })
      );
    }
    this.#finish(operationId, failure ?? undefined);
  }

  /** Everything up to the push; a retry skips what is already done. */
  async #work(operationId: string, step: TaskStep): Promise<Failure | null> {
    const workspace = this.options.workspace();
    const { agent } = this.options;

    const cloneFailure = await step.do("clone", RETRIES, (attempt) => {
      if (this.get(operationId)!.cloned) return null;
      return this.#try(operationId, "clone", attempt, async (connect) => {
        await workspace.clone(await connect(), this.get(operationId)!);
        this.#update(operationId, { cloned: true, phase: "working" });
      });
    });
    if (cloneFailure) return cloneFailure;

    // Not a step: the agent keeps its own journal, and may take hours.
    if (!this.get(operationId)!.asked) {
      const prompt = this.#kv.get<Uint8Array>(PROMPT_PREFIX + operationId);
      await agent.ask(operationId, new TextDecoder().decode(prompt));
      this.#update(operationId, { asked: true });
      this.#kv.delete(PROMPT_PREFIX + operationId);
    }
    await agent.settled(operationId);

    const commitFailure = await step.do("commit", RETRIES, (attempt) => {
      const record = this.#update(operationId, { phase: "pushing" });
      if (record.result) return null;
      return this.#try(operationId, "commit", attempt, async () => {
        const message = `Agent run ${operationId}`;
        const result = await workspace.commit(record, message);
        this.#update(operationId, { result });
      });
    });
    if (commitFailure) return commitFailure;

    return await step.do("push", RETRIES, (attempt) => {
      const record = this.get(operationId)!;
      const commit = record.result?.commit;
      if (commit === undefined) return null;
      return this.#try(operationId, "push", attempt, async (connect) => {
        await workspace.push(await connect(), record, commit);
      });
    });
  }

  async #remote(
    operationId: string,
    { signal }: TaskStepAttempt,
  ): Promise<Remote> {
    const token = await this.#tokens.get(operationId);
    if (token === undefined) {
      throw new CodeError(
        "token_missing",
        "The app no longer has the remote's token. Retry with a token.",
      );
    }
    const { remote } = this.get(operationId)!;
    return new Remote({ remote, token, signal });
  }

  /**
   * Make one attempt at a step. A problem that may pass is thrown, so that the
   * Task tries again later; any other one is the step's result.
   */
  async #try(
    operationId: string,
    step: Failure["step"],
    attempt: TaskStepAttempt,
    work: (connect: () => Promise<Remote>) => Promise<void>,
  ): Promise<Failure | null> {
    const last = attempt.attempt >= ATTEMPTS;
    if (attempt.attempt > ATTEMPTS) {
      return {
        step,
        reason: "interrupted",
        message:
          `The app was stopped ${ATTEMPTS} times during this step. The repository probably needs more memory or time than the app has.`,
      };
    }
    let remote: Remote | undefined;
    try {
      await work(async () => remote = await this.#remote(operationId, attempt));
      return null;
    } catch (cause) {
      // What the remote did says more than what Git made of it.
      const problem = remote?.problem ??
        (cause instanceof CodeError ? cause : undefined);
      const text = problem?.message ?? messageOf(cause);
      const message = remote?.scrub(text) ?? text;
      if ((problem?.transient ?? true) && !last) {
        console.warn("Trying again", { operationId, step, message });
        // Unchanged where possible: the SDK recognizes the platform's errors.
        throw !problem && message === text ? cause : new Error(message);
      }
      return { step, reason: problem?.reason ?? "failed", message };
    }
  }
}

/** The first cause: the Git client can take it for something it is not. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause ? messageOf(error.cause) : error.message;
}
