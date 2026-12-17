// SPDX-License-Identifier: MIT
/**
 * The routes of one agent object, the same for every harness. A subclass adds
 * the harness: `PiHarness` now, and the SDK's `ContainerHarness` for Claude
 * Code and Codex, whose `wait()` and `pending()` have the same shape.
 *
 * @module
 */
import { DurableObject } from "cloudflare:workers";
import {
  ApiError,
  failure,
  IdSchema,
  MAX_REQUEST_BYTES,
  type Operation,
  type OperationDetails,
  type Receipt,
  reply,
  type SubmitRequest,
  SubmitSchema,
  type TranscriptMessage,
  WaitSchema,
} from "./protocol.ts";

/** What the routes need from an SDK harness. */
export interface AgentHarness {
  wait(
    operationId: string,
    options: { signal: AbortSignal },
  ): Promise<{ status: "done" | "unanswered"; reason?: string; text?: string }>;
  pending(): Promise<
    readonly { operationId: string; status: "queued" | "running" }[]
  >;
}

/** Both harnesses end a wait with this reason when they never got the id. */
const NOT_FOUND = "not_found";

/** Read and check the body of a submission. */
async function readSubmission(request: Request): Promise<SubmitRequest> {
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
  const parsed = SubmitSchema.safeParse(body);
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

async function digest(request: SubmitRequest): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([request.prompt, request.model])),
  );
  return new Uint8Array(bytes).toHex();
}

/** One session of one agent, addressed by its Durable Object's name. */
export abstract class SessionAgent extends DurableObject<Env> {
  abstract readonly harness: AgentHarness;

  /** Check or set up what a prompt needs; throws before anything is stored. */
  protected abstract prepare(request: SubmitRequest): Promise<void>;
  /** Store a prompt; resolves before the model runs. */
  protected abstract start(request: SubmitRequest): Promise<Receipt>;
  /** Facts about a settled operation that the harness's result leaves out. */
  protected abstract details(operationId: string): Promise<OperationDetails>;
  /** The session's messages, oldest first. */
  protected abstract transcript(): Promise<TranscriptMessage[]>;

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
    // "", v1, agents, <agent>, <session>, then the route.
    const [route, id, ...rest] = url.pathname.split("/").slice(5);
    const on = (method: string, hasId: boolean) =>
      request.method === method && rest.length === 0 &&
      (id !== undefined) === hasId;

    if (route === "operations" && on("POST", false)) {
      const receipt = await this.#submit(await readSubmission(request));
      return reply({ receipt }, { status: receipt.accepted ? 202 : 200 });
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

  async #submit(request: SubmitRequest): Promise<Receipt> {
    const key = keyOf(request.operationId);
    const sent = await digest(request);
    await this.prepare(request);
    const known = this.ctx.storage.kv.get<string>(key);
    if (known !== undefined && known !== sent) {
      throw new ApiError(
        409,
        "operation_conflict",
        `Operation ${request.operationId} was submitted with another prompt or model.`,
      );
    }
    // Saved before the submission, so a resend after a crash still matches.
    this.ctx.storage.kv.put(key, sent);
    return await this.start(request);
  }

  /**
   * Read an operation, waiting up to `waitMs` for it to settle. `wait()` is the
   * only call that tells an unknown id from a settled one, and `pending()` the
   * only one that tells queued from running.
   */
  async #read(operationId: string, waitMs: number): Promise<Operation> {
    const unknown = new ApiError(
      404,
      "operation_not_found",
      `This session has no operation ${operationId}.`,
    );
    // Asking the harness would give a new session the default model.
    if (this.ctx.storage.kv.get(keyOf(operationId)) === undefined) {
      throw unknown;
    }
    const identity = { operationId, session: this.ctx.id.name! };
    const unsettled = async () =>
      (await this.harness.pending())
        .find((operation) => operation.operationId === operationId)?.status;

    const status = await unsettled();
    if (status && waitMs === 0) return { ...identity, status };
    // A settled or unknown operation answers at once, whatever the signal.
    const timeout = AbortSignal.timeout(waitMs || 5_000);
    let result;
    try {
      result = await this.harness.wait(operationId, { signal: timeout });
    } catch (error) {
      if (!timeout.aborted) throw error;
      // It may have settled just now; the caller's next read says so.
      return { ...identity, status: await unsettled() ?? "running" };
    }
    // Recorded, but a crash came before the harness got it.
    if (result.reason === NOT_FOUND) throw unknown;
    return {
      ...identity,
      status: result.status,
      ...(result.status === "done"
        ? { text: result.text ?? "" }
        : { reason: result.reason ?? "unknown" }),
      ...await this.details(operationId),
    };
  }
}
