// SPDX-License-Identifier: MIT
/**
 * The routes of one agent object, the same for every harness. A subclass adds
 * the harness: `PiHarness` now, and the SDK's `ContainerHarness` for Claude
 * Code and Codex, whose `wait()` and `pending()` have the same shape.
 *
 * @module
 */
import { DurableObject } from "cloudflare:workers";
import type { z } from "zod";
import { CodeRuns } from "./code.ts";
import {
  ApiError,
  failure,
  IdSchema,
  MAX_REQUEST_BYTES,
  type Operation,
  type OperationDetails,
  type Receipt,
  reply,
  RetrySchema,
  type SubmitRequest,
  SubmitSchema,
  type TranscriptMessage,
  WaitSchema,
} from "./protocol.ts";
import { CodeWorkspace } from "./workspace.ts";

/** What the routes need from an SDK harness. */
export interface AgentHarness {
  wait(
    operationId: string,
    options?: { signal: AbortSignal },
  ): Promise<{ status: "done" | "unanswered"; reason?: string; text?: string }>;
  pending(): Promise<
    readonly { operationId: string; status: "queued" | "running" }[]
  >;
}

/** Both harnesses end a wait with this reason when they never got the id. */
const NOT_FOUND = "not_found";

/** Read a request's body and check it. */
async function readBody<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      throw new ApiError(
        413,
        "request_too_large",
        `The request is over ${MAX_REQUEST_BYTES} bytes.`,
      );
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(await new Blob(chunks).text());
  } catch {
    throw new ApiError(400, "invalid_request", "The body is not JSON.");
  }
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const { path, message } = parsed.error.issues[0]!;
  throw new ApiError(
    400,
    "invalid_request",
    `${path.join(".") || "body"}: ${message}`,
  );
}

const KEY_PREFIX = "operation:";
const keyOf = (operationId: string): string => KEY_PREFIX + operationId;
/** Whether the session's operations work on code; the first one decides. */
const KIND_KEY = "session:kind";
type SessionKind = "code" | "plain";

/** What makes two submissions the same. A token may be a new one. */
async function digest(
  { prompt, model, code }: SubmitRequest,
): Promise<string> {
  const same = [prompt, model, code?.remote, code?.commit, code?.branch];
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(same)),
  );
  return new Uint8Array(bytes).toHex();
}

/** One session of one agent, addressed by its Durable Object's name. */
export abstract class SessionAgent extends DurableObject<Env> {
  abstract readonly harness: AgentHarness;

  #workspace?: CodeWorkspace;
  /** Made on first use: a session without code needs none of its tables. */
  protected get workspace(): CodeWorkspace {
    return this.#workspace ??= new CodeWorkspace(this.ctx.storage);
  }

  readonly code = new CodeRuns({
    storage: this.ctx.storage,
    env: this.env,
    workspace: () => this.workspace,
    agent: {
      ask: (operationId, prompt) => this.start({ operationId, prompt }),
      settled: (operationId) => this.harness.wait(operationId),
    },
  });

  /** One at a time, so each submission sees what the one before it did. */
  #submitting: Promise<unknown> = Promise.resolve();

  /** Check or set up what a prompt needs; throws before anything is stored. */
  protected abstract prepare(request: SubmitRequest): Promise<void>;
  /** Give the harness a prompt; resolves before the model runs. */
  protected abstract start(
    prompt: Pick<SubmitRequest, "operationId" | "prompt">,
  ): Promise<{ accepted: boolean }>;
  /** Facts about a settled operation that the harness's result leaves out. */
  protected abstract details(operationId: string): Promise<OperationDetails>;
  /** The session's messages, oldest first. */
  protected abstract transcript(): Promise<TranscriptMessage[]>;

  /** Whether this session's agent works on code. */
  protected get worksOnCode(): boolean {
    return this.ctx.storage.kv.get<SessionKind>(KIND_KEY) === "code";
  }

  /** The Lifecycle calls this when the object starts. */
  async onStart(): Promise<void> {
    await this.code.sweep();
  }

  /** The Lifecycle calls this after each alarm. */
  async onAlarm(): Promise<void> {
    await this.code.sweep();
  }

  /** The Lifecycle calls this for each HTTP request. */
  async onRequest(request: Request): Promise<Response> {
    try {
      return await this.#route(request);
    } catch (error) {
      return failure(error);
    }
  }

  async #route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // "", v2, agents, <agent>, <session>, then the route.
    const [route, id, ...rest] = url.pathname.split("/").slice(5);
    const on = (method: string, hasId: boolean) =>
      request.method === method && rest.length === 0 &&
      (id !== undefined) === hasId;

    if (route === "operations" && on("POST", false)) {
      const body = await readBody(request, SubmitSchema);
      const receipt = await this.#inTurn(() => this.#submit(body));
      return reply({ receipt }, { status: receipt.accepted ? 202 : 200 });
    }
    if (
      route === "operations" && request.method === "POST" &&
      rest.length === 1 && rest[0] === "retry"
    ) {
      const { token } = await readBody(request, RetrySchema);
      const receipt = await this.#inTurn(() => this.#retry(id!, token));
      return reply({ receipt });
    }
    if (route === "operations" && on("GET", true)) {
      const waitMs = WaitSchema.safeParse(
        url.searchParams.get("waitMs") ?? "0",
      );
      const operationId = IdSchema.safeParse(id);
      if (!waitMs.success || !operationId.success) {
        throw new ApiError(400, "invalid_request", "Bad waitMs or id.");
      }
      return reply({
        operation: await this.#read(operationId.data, waitMs.data),
      });
    }
    if (route === "transcript" && on("GET", false)) {
      const { kv } = this.ctx.storage;
      const [used] = kv.list({ prefix: KEY_PREFIX, limit: 1 });
      return reply({ messages: used ? await this.transcript() : [] });
    }
    throw new ApiError(404, "route_not_found", "No such route.");
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#submitting.then(work);
    this.#submitting = result.catch(() => {});
    return result;
  }

  #receipt(operationId: string, accepted: boolean): Receipt {
    return { operationId, session: this.ctx.id.name!, accepted };
  }

  async #submit(request: SubmitRequest): Promise<Receipt> {
    const { operationId, prompt, code } = request;
    const { kv } = this.ctx.storage;
    const key = keyOf(operationId);
    const sent = await digest(request);
    const known = kv.get<string>(key);
    if (known !== undefined && known !== sent) {
      throw new ApiError(
        409,
        "operation_conflict",
        `Operation ${operationId} was submitted with another prompt, model, or code.`,
      );
    }
    const kind: SessionKind = code ? "code" : "plain";
    const fixed = kv.get<SessionKind>(KIND_KEY);
    if (fixed !== undefined && fixed !== kind) {
      throw new ApiError(
        409,
        "session_kind_fixed",
        fixed === "code"
          ? "This session works on code, so each prompt needs code. Give it, or start a new session."
          : "This session has no code. Start a new session for it.",
      );
    }
    if (code) this.code.check(operationId, code);
    kv.put(KIND_KEY, kind);
    try {
      await this.prepare(request);
    } catch (error) {
      // Nothing was started, so the next prompt may still decide.
      if (fixed === undefined) kv.delete(KIND_KEY);
      throw error;
    }
    // Saved before the submission, so a resend after a crash still matches.
    kv.put(key, sent);
    const accepted = code
      ? await this.code.submit(operationId, code, prompt)
      : (await this.start(request)).accepted;
    return this.#receipt(operationId, accepted);
  }

  async #retry(operationId: string, token: string): Promise<Receipt> {
    if (!this.code.get(operationId)) throw unknownOperation(operationId);
    await this.code.retry(operationId, token);
    return this.#receipt(operationId, false);
  }

  /**
   * Read an operation, waiting up to `waitMs` for it to settle. `wait()` is the
   * only call that tells an unknown id from a settled one, and `pending()` the
   * only one that tells queued from running.
   */
  async #read(operationId: string, waitMs: number): Promise<Operation> {
    // Asking the harness would give a new session the default model.
    if (this.ctx.storage.kv.get(keyOf(operationId)) === undefined) {
      throw unknownOperation(operationId);
    }
    if (this.worksOnCode) return await this.#readCode(operationId, waitMs);
    const identity = { operationId, session: this.ctx.id.name! };
    const unsettled = async () =>
      (await this.harness.pending())
        .find((operation) => operation.operationId === operationId)?.status;

    const status = await unsettled();
    if (status && waitMs === 0) return { ...identity, status };
    // A settled or unknown operation answers at once, whatever the signal.
    const timeout = AbortSignal.timeout(waitMs || 5_000);
    try {
      await this.harness.wait(operationId, { signal: timeout });
    } catch (error) {
      if (!timeout.aborted) throw error;
      // It may have settled just now; the caller's next read says so.
      return { ...identity, status: await unsettled() ?? "running" };
    }
    return { ...identity, ...await this.#outcome(operationId) };
  }

  /** The same for an operation on code, which is over only after its push. */
  async #readCode(operationId: string, waitMs: number): Promise<Operation> {
    await this.code.wait(operationId, waitMs);
    const record = this.code.get(operationId);
    // Recorded, but a crash came before its code was.
    if (!record) throw unknownOperation(operationId);
    const { phase, finished, failure, result } = record;
    const identity = { operationId, session: this.ctx.id.name! };
    const { remote, startCommit, branch } = record;
    const code = { remote, startCommit, branch, ...result };
    if (!finished) {
      return { ...identity, status: "running", code: { ...code, phase } };
    }
    const outcome = record.asked
      ? await this.#outcome(operationId)
      : { status: "failed" as const };
    return {
      ...identity,
      ...outcome,
      code,
      ...(failure && { status: "failed", failure }),
    };
  }

  /** What a settled operation ended with. */
  async #outcome(
    operationId: string,
  ): Promise<Omit<Operation, "operationId" | "session">> {
    const { status, reason, text } = await this.harness.wait(operationId);
    // Recorded, but a crash came before the harness got it.
    if (reason === NOT_FOUND) throw unknownOperation(operationId);
    return {
      status,
      ...(status === "done"
        ? { text: text ?? "" }
        : { reason: reason ?? "unknown" }),
      ...await this.details(operationId),
    };
  }
}

function unknownOperation(operationId: string): ApiError {
  return new ApiError(
    404,
    "operation_not_found",
    `This session has no operation ${operationId}.`,
  );
}
