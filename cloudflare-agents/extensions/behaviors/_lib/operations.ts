// SPDX-License-Identifier: MIT
/**
 * The life of one operation, and how a later call picks it up.
 *
 * An operation is recorded before it is sent. But in Swamp's default datastore
 * a method's data is committed only when the method ends, so a killed process
 * leaves no record. The operation's id is therefore computed from what is
 * already committed: the next call gets the same id and can ask the app for it.
 *
 * @module
 */
import { AppClient } from "./client.ts";
import {
  CloudflareAgentsError,
  CodeFailedError,
  RefusedError,
  StillRunningError,
  UnansweredError,
  UnavailableError,
  UnknownOperationError,
} from "./errors.ts";
import { pause } from "./pause.ts";
import {
  type JsonRecord,
  type OperationRecord,
  OperationRecordSchema,
  type Provider,
  type RunResult,
  RunResultSchema,
  type SettledOperation,
} from "./schemas.ts";

/** Longest the app is asked to hold one request. */
export const MAX_POLL_MS = 25_000;
/** Pause between two reads that both found the operation unfinished. */
const POLL_PAUSE_MS = 250;
const MAX_RETRY_MS = 15_000;
/** Attempts at a request that nothing else retries. */
const ATTEMPTS = 5;

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** The behavior's configuration. */
export interface Globals {
  url: string;
  token: string;
  provider: Provider;
  defaultModel?: string;
  timeoutMs: number;
}

/** The parts of Swamp's method context this behavior uses. */
export interface BehaviorContext {
  globalArgs: Globals;
  definition: { id: string; name: string };
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: JsonRecord): void;
    warning(message: string, properties?: JsonRecord): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  readModelData(
    behavior: string,
    spec: string,
  ): Promise<{ attributes: unknown }[]>;
}

/** An operation and the record it was just stored in. */
export interface StoredOperation {
  operation: OperationRecord;
  handle: DataHandle;
}

/** A prompt to run. */
export interface Prompt {
  name?: string;
  prompt: string;
  model?: string;
  /** Session to continue; without one the prompt gets its own. */
  session?: string;
  /** Code to work on, without the remote's token. */
  code?: { remote: string; commit: string; branch?: string };
}

const now = (): string => new Date().toISOString();
const trimUrl = (url: string): string => url.replace(/\/+$/, "");
const retryDelay = (failures: number): number =>
  Math.min(500 * 2 ** (failures - 1), MAX_RETRY_MS);

const isFinished = ({ status }: OperationRecord): boolean =>
  ["done", "unanswered", "refused", "lost"].includes(status);

async function hash(...parts: (string | undefined)[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest).toHex().slice(0, 32);
}

/** The operations one behavior has recorded, and the app that runs them. */
export class Operations {
  readonly #client: AppClient;

  /** `codeToken` is the token of the code's remote. It is sent, never stored. */
  constructor(
    private readonly ctx: BehaviorContext,
    private readonly codeToken?: string,
  ) {
    const { url, token, timeoutMs } = ctx.globalArgs;
    this.#client = new AppClient({
      url,
      token,
      codeToken,
      timeoutMs,
      signal: ctx.signal,
    });
  }

  /**
   * The newest operation with this name, or the one recorded last. `session` is
   * where to look for one that a killed process left no record of.
   */
  async find(
    name?: string,
    session?: string,
  ): Promise<OperationRecord | undefined> {
    const recorded = await this.#recorded(name);
    const wanted = name ?? recorded?.name;
    if (wanted === undefined || (recorded && !isFinished(recorded))) {
      return recorded;
    }
    // A killed process may have started a newer one and left no record.
    const next = await this.#next(wanted, recorded, session);
    try {
      const { status, model, code } = await this.#retry(() =>
        this.#client.read(next, 0)
      );
      this.ctx.logger.info("The app has an unrecorded run of {name}", {
        name: wanted,
      });
      // Not finished here until its result is recorded too.
      const seen = status === "queued" ? status : "running";
      return {
        ...next,
        model,
        code: code &&
          {
            remote: code.remote,
            commit: code.startCommit,
            branch: code.branch,
          },
        status: seen,
      };
    } catch (error) {
      if (error instanceof UnknownOperationError) return recorded;
      throw error;
    }
  }

  /**
   * Record a prompt as a new operation, before anything is sent. An unfinished
   * operation with the same name and prompt is continued instead.
   */
  async record(request: Prompt): Promise<OperationRecord> {
    const { provider, defaultModel } = this.ctx.globalArgs;
    const { prompt, model = defaultModel, session, code } = request;
    const parts = [provider, model, prompt];
    if (session || code) parts.push(session, code?.remote, code?.commit);
    const name = request.name ??
      `prompt-${(await hash(...parts)).slice(0, 12)}`;
    const previous = await this.#recorded(name);
    const isSame = previous?.prompt === prompt && previous.model === model &&
      previous.provider === provider &&
      (session ?? previous.operationId) === previous.session &&
      previous.code?.remote === code?.remote &&
      previous.code?.commit === code?.commit &&
      (code?.branch ?? previous.code?.branch) === previous.code?.branch;
    if (
      !previous || isFinished(previous) ||
      // A failed run is there to be retried, but it holds up nothing else.
      (previous.status === "failed" && !isSame)
    ) {
      const next = await this.#next(name, previous, session);
      const operation = {
        ...next,
        prompt,
        model,
        code: targetOf(code, next.operationId),
      };
      await this.#save(operation);
      return operation;
    }
    if (previous.prompt === undefined) {
      // Only the app knows its prompt; sending this one compares them.
      return {
        ...previous,
        prompt,
        model,
        code: targetOf(code, previous.operationId),
        status: "recorded",
      };
    }
    if (!isSame) throw this.#busy(name);
    this.ctx.logger.info("Continuing the unfinished run of {name}", { name });
    return previous;
  }

  /** Make sure the app has the operation. Safe to repeat: it has an id. */
  async send(operation: OperationRecord): Promise<StoredOperation> {
    const { name, prompt, model, code, status, reason } = operation;
    if (status === "refused" || status === "lost") {
      throw new CloudflareAgentsError(
        `"${name}" has no result: the app ${
          status === "lost" ? "lost it" : `refused it (${reason})`
        }. Run the prompt again to start over.`,
      );
    }
    if (status !== "recorded" || prompt === undefined) {
      return await this.#resume(operation);
    }
    if (this.#moved(operation)) {
      throw new CloudflareAgentsError(
        `"${name}" may already have been sent to ${operation.url}. Set url back to finish it, or run the prompt under another name.`,
      );
    }
    const token = this.codeToken;
    if (code && token === undefined) {
      throw new CloudflareAgentsError(
        `"${name}" has not reached the app yet, and its code needs a token, which is never stored. Give codeToken.`,
      );
    }
    try {
      const { accepted } = await this.#retry(() =>
        this.#client.submit(operation, {
          prompt,
          model,
          code: code && { ...code, token: token! },
        })
      );
      if (!accepted) {
        this.ctx.logger.info("The app already had {name}", { name });
      }
      return await this.#update(operation, "submitted");
    } catch (error) {
      if (error instanceof UnavailableError) {
        throw new UnavailableError(
          `"${name}" is recorded but not sent: wait sends it again. ${error.message}`,
        );
      }
      if (!(error instanceof RefusedError)) throw error;
      if (error.code === "operation_conflict") {
        // A killed process sent another prompt. Keep that run collectable.
        await this.#save({
          ...operation,
          prompt: undefined,
          model: undefined,
          code: undefined,
          status: "submitted",
        });
        throw this.#busy(name);
      }
      await this.#update(operation, "refused", error.code);
      throw error;
    }
  }

  /** Let a sent operation go on if it failed and there is a token for it. */
  async #resume(operation: OperationRecord): Promise<StoredOperation> {
    const token = this.codeToken;
    if (token === undefined) return await this.#save(operation);
    try {
      const { status } = await this.#retry(() =>
        this.#client.read(operation, 0)
      );
      if (status !== "failed") return await this.#save(operation);
      await this.#retry(() => this.#client.retry(operation, token));
    } catch (error) {
      // Following it reports this, and says what to do.
      if (error instanceof UnknownOperationError) {
        return await this.#save(operation);
      }
      throw error;
    }
    this.ctx.logger.info("The app goes on with {name}", {
      name: operation.name,
    });
    return await this.#update(operation, "submitted");
  }

  /**
   * Wait for a sent operation and record its result. Throws if it has no
   * answer, or if its code could not be cloned or pushed.
   */
  async collect(
    operation: OperationRecord,
    waitTimeoutMs: number,
  ): Promise<DataHandle> {
    const result = await this.#recordedResult(operation) ??
      resultOf(operation, await this.#follow(operation, waitTimeoutMs));
    // The result first: an interruption here leaves the operation unfinished.
    const handle = await this.ctx.writeResource(
      "runResult",
      `run-${operation.name}`,
      result,
    );
    if (operation.status !== result.status) {
      await this.#update(operation, result.status, result.reason);
    }
    const { name } = operation;
    const { status, reason, error, output, code } = result;
    if (status === "unanswered") {
      throw new UnansweredError(sentences(
        `"${name}" ended without an answer (${reason}).`,
        code?.changed && `What it changed is on ${code.branch}.`,
        error,
      ));
    }
    if (status === "failed") {
      throw new CodeFailedError(sentences(
        `"${name}" is not finished (${reason}).`,
        error,
        output && "The agent's answer is recorded.",
        "Call wait with codeToken to go on from there.",
      ));
    }
    return handle;
  }

  async #follow(
    operation: OperationRecord,
    waitTimeoutMs: number,
  ): Promise<SettledOperation> {
    const { name } = operation;
    const deadline = Date.now() + waitTimeoutMs;
    const left = () => Math.max(0, deadline - Date.now());
    let current = operation;
    let failures = 0;
    let problem = "";
    for (;;) {
      let delay = POLL_PAUSE_MS;
      try {
        const state = await this.#client.read(
          operation,
          Math.min(left(), MAX_POLL_MS),
        );
        failures = 0;
        problem = "";
        if (
          state.status === "done" || state.status === "unanswered" ||
          state.status === "failed"
        ) return state;
        if (state.status !== current.status) {
          const stored = await this.#update(current, state.status);
          current = stored.operation;
        }
      } catch (error) {
        if (error instanceof UnknownOperationError) {
          return await this.#lose(current);
        }
        if (!(error instanceof UnavailableError)) throw error;
        this.#warn(error);
        problem = error.message;
        delay = retryDelay(++failures);
      }
      if (left() === 0) {
        throw new StillRunningError(
          `"${name}" had no result after ${waitTimeoutMs} ms; it was last seen ${current.status}. It carries on in the app: wait collects it. ${problem}`
            .trim(),
        );
      }
      await pause(Math.min(delay, left()), this.ctx.signal);
    }
  }

  /** The app had this operation and no longer does. Never rerun it silently. */
  async #lose(operation: OperationRecord): Promise<never> {
    const { name, url } = operation;
    if (this.#moved(operation)) {
      throw new UnknownOperationError(
        `The app at ${this.ctx.globalArgs.url} does not know "${name}", which was sent to ${url}. Set url back to collect it.`,
      );
    }
    await this.#update(operation, "lost", "operation_not_found");
    throw new UnknownOperationError(
      `The app accepted "${name}" but no longer knows it. Its storage was probably deleted. Run the prompt again if repeating it is safe.`,
    );
  }

  /** The operation that follows `previous`: the same one however often asked. */
  async #next(
    name: string,
    previous?: OperationRecord,
    session?: string,
  ): Promise<OperationRecord> {
    const { definition, globalArgs } = this.ctx;
    const id = await hash(definition.id, name, previous?.operationId);
    return {
      name,
      operationId: id,
      // By default one of its own, so no run sees another's conversation.
      session: session ?? id,
      provider: globalArgs.provider,
      url: trimUrl(globalArgs.url),
      status: "recorded",
      createdAt: now(),
      updatedAt: now(),
    };
  }

  async #recorded(name?: string): Promise<OperationRecord | undefined> {
    const records = await this.#read("operation");
    return records.map((record) => OperationRecordSchema.parse(record))
      .filter((operation) => name === undefined || operation.name === name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  /** Make a request again while the app is out of reach. */
  async #retry<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 1;; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof UnavailableError) || attempt === ATTEMPTS) {
          throw error;
        }
        this.#warn(error);
        await pause(retryDelay(attempt), this.ctx.signal);
      }
    }
  }

  #busy(name: string): CloudflareAgentsError {
    return new CloudflareAgentsError(
      `"${name}" has an unfinished run with another prompt, model, session, or code. Collect it with wait, or use another name.`,
    );
  }

  async #recordedResult(
    { name, operationId }: OperationRecord,
  ): Promise<RunResult | undefined> {
    const records = await this.#read("runResult");
    return records.map((record) => RunResultSchema.parse(record))
      .find((result) =>
        result.name === name && result.operationId === operationId &&
        // A failed one may have gone on since.
        result.status !== "failed"
      );
  }

  async #read(spec: "operation" | "runResult"): Promise<unknown[]> {
    const { definition } = this.ctx;
    const records = await this.ctx.readModelData(definition.name, spec);
    return records.map(({ attributes }) => attributes);
  }

  /** Whether `url` was changed since the operation was recorded. */
  #moved({ url }: OperationRecord): boolean {
    return url !== trimUrl(this.ctx.globalArgs.url);
  }

  async #update(
    operation: OperationRecord,
    status: OperationRecord["status"],
    reason?: string,
  ): Promise<StoredOperation> {
    return await this.#save({
      ...operation,
      status,
      reason,
      updatedAt: now(),
    });
  }

  async #save(operation: OperationRecord): Promise<StoredOperation> {
    const handle = await this.ctx.writeResource(
      "operation",
      `operation-${operation.name}`,
      operation,
    );
    return { operation, handle };
  }

  #warn(error: Error): void {
    this.ctx.logger.warning("Trying again: {problem}", {
      problem: error.message,
    });
  }
}

const sentences = (...parts: (string | false | undefined)[]): string =>
  parts.flatMap((part) => part ? [/[.!?]$/.test(part) ? part : `${part}.`] : [])
    .join(" ");

/** The code to record, with a result branch of its own unless one is named. */
function targetOf(
  code: Prompt["code"],
  operationId: string,
): OperationRecord["code"] {
  return code && { ...code, branch: code.branch ?? `agent/${operationId}` };
}

function resultOf(
  { name, provider }: OperationRecord,
  operation: SettledOperation,
): RunResult {
  const { operationId, session, status, model, usage } = operation;
  let { error } = operation;
  let reason;
  if (operation.status === "unanswered") reason = operation.reason;
  if (operation.status === "failed") {
    const { step, reason: cause, message } = operation.failure;
    reason = `${step}_${cause}`;
    error = message;
  }
  return {
    output: operation.status === "unanswered" ? "" : operation.text ?? "",
    exitCode: status === "done" ? 0 : 1,
    sessionId: session,
    usage: usage && { ...usage, model },
    capacityStop: operation.capacityStop,
    name,
    operationId,
    status,
    reason,
    error,
    truncated: operation.truncated,
    provider,
    model,
    code: operation.code,
    updatedAt: now(),
  };
}
