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

  constructor(private readonly ctx: BehaviorContext) {
    const { url, token, timeoutMs } = ctx.globalArgs;
    this.#client = new AppClient({ url, token, timeoutMs, signal: ctx.signal });
  }

  /** The newest operation with this name, or the one recorded last. */
  async find(name?: string): Promise<OperationRecord | undefined> {
    const recorded = await this.#recorded(name);
    const wanted = name ?? recorded?.name;
    if (wanted === undefined || (recorded && !isFinished(recorded))) {
      return recorded;
    }
    // A killed process may have started a newer one and left no record.
    const next = await this.#next(wanted, recorded);
    try {
      const { status, model } = await this.#retry(() =>
        this.#client.read(next, 0)
      );
      this.ctx.logger.info("The app has an unrecorded run of {name}", {
        name: wanted,
      });
      // Not finished here until its result is recorded too.
      const seen = status === "queued" ? status : "running";
      return { ...next, model, status: seen };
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
    const { prompt, model = defaultModel } = request;
    const name = request.name ??
      `prompt-${(await hash(provider, model, prompt)).slice(0, 12)}`;
    const previous = await this.#recorded(name);
    if (!previous || isFinished(previous)) {
      const operation = { ...await this.#next(name, previous), prompt, model };
      await this.#save(operation);
      return operation;
    }
    if (previous.prompt === undefined) {
      // Only the app knows its prompt; sending this one compares them.
      return { ...previous, prompt, model, status: "recorded" };
    }
    if (
      previous.prompt !== prompt || previous.model !== model ||
      previous.provider !== provider
    ) throw this.#busy(name);
    this.ctx.logger.info("Continuing the unfinished run of {name}", { name });
    return previous;
  }

  /** Make sure the app has the operation. Safe to repeat: it has an id. */
  async send(operation: OperationRecord): Promise<StoredOperation> {
    const { name, prompt, model, status, reason } = operation;
    if (status === "refused" || status === "lost") {
      throw new CloudflareAgentsError(
        `"${name}" has no result: the app ${
          status === "lost" ? "lost it" : `refused it (${reason})`
        }. Run the prompt again to start over.`,
      );
    }
    if (status !== "recorded" || prompt === undefined) {
      return await this.#save(operation);
    }
    if (this.#moved(operation)) {
      throw new CloudflareAgentsError(
        `"${name}" may already have been sent to ${operation.url}. Set url back to finish it, or run the prompt under another name.`,
      );
    }
    try {
      const { accepted } = await this.#retry(() =>
        this.#client.submit(operation, prompt, model)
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
          status: "submitted",
        });
        throw this.#busy(name);
      }
      await this.#update(operation, "refused", error.code);
      throw error;
    }
  }

  /** Wait for a sent operation and record its result; throw if unanswered. */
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
    if (result.status === "unanswered") {
      throw new UnansweredError(
        `"${operation.name}" ended without an answer (${result.reason}). ${
          result.error ?? ""
        }`.trim(),
      );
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
        if (state.status === "done" || state.status === "unanswered") {
          return state;
        }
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
  ): Promise<OperationRecord> {
    const { definition, globalArgs } = this.ctx;
    const id = await hash(definition.id, name, previous?.operationId);
    return {
      name,
      operationId: id,
      // A session of its own, so no run sees another's conversation.
      session: id,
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
      `"${name}" has an unfinished run with another prompt or model. Collect it with wait, or use another name.`,
    );
  }

  async #recordedResult(
    { name, operationId }: OperationRecord,
  ): Promise<RunResult | undefined> {
    const records = await this.#read("runResult");
    return records.map((record) => RunResultSchema.parse(record))
      .find((result) =>
        result.name === name && result.operationId === operationId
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

function resultOf(
  { name, provider }: OperationRecord,
  operation: SettledOperation,
): RunResult {
  const { operationId, session, status, model, usage } = operation;
  const done = status === "done";
  return {
    output: done ? operation.text : "",
    exitCode: done ? 0 : 1,
    sessionId: session,
    usage: usage && { ...usage, model },
    capacityStop: operation.capacityStop,
    name,
    operationId,
    status,
    reason: done ? undefined : operation.reason,
    error: operation.error,
    truncated: operation.truncated,
    provider,
    model,
    updatedAt: now(),
  };
}
