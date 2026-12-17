// SPDX-License-Identifier: MIT
/**
 * HTTP client for the agent app. Replies are untrusted: they are size-limited
 * and validated, and the token is removed from them.
 *
 * @module
 */
import type { z } from "npm:zod@4";
import {
  AuthError,
  IncompatibleAppError,
  RefusedError,
  UnavailableError,
  UnknownOperationError,
} from "./errors.ts";
import {
  AGENT_PATHS,
  EnvelopeSchema,
  type JsonValue,
  type Operation,
  OperationReplySchema,
  PROTOCOL_VERSION,
  type Provider,
  type Receipt,
  SubmitReplySchema,
} from "./schemas.ts";

const MAX_RESPONSE_BYTES = 8_388_608;
const MAX_MESSAGE_LENGTH = 500;

/** How to reach one app. */
export interface ClientOptions {
  url: string;
  token: string;
  /** The token of the code's remote, to keep it out of messages too. */
  codeToken?: string;
  /** Limit for one request, on top of any time the app is asked to wait. */
  timeoutMs: number;
  signal: AbortSignal;
}

/** Where one operation lives in the app. */
export interface OperationAddress {
  provider: Provider;
  session: string;
  operationId: string;
}

/** Code for an operation, as the app takes it. */
export interface CodeSource {
  remote: string;
  token: string;
  commit: string;
  branch: string;
}

interface AppRequest {
  path: string;
  body?: object;
  /** Time the app was asked to wait before it answers. */
  waitMs?: number;
}

interface AppResponse {
  status: number;
  text: string;
}

/** The network's own words; `fetch` keeps them in the cause. */
function messageOf(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  return cause.cause instanceof Error ? cause.cause.message : cause.message;
}

/** Speaks the app's HTTP contract. */
export class AppClient {
  readonly #base: string;

  constructor(private readonly options: ClientOptions) {
    this.#base = options.url.replace(/\/+$/, "");
  }

  /** Send a prompt. Sending the same operation again starts nothing new. */
  async submit(
    address: OperationAddress,
    { prompt, model, code }: {
      prompt: string;
      model?: string;
      code?: CodeSource;
    },
  ): Promise<Receipt> {
    const { operationId } = address;
    return await this.#receipt(address, {
      path: pathOf(address),
      body: { operationId, prompt, model, code },
    });
  }

  /** Let a failed operation go on from where it failed. */
  async retry(address: OperationAddress, token: string): Promise<Receipt> {
    return await this.#receipt(address, {
      path: `${pathOf(address)}/${address.operationId}/retry`,
      body: { token },
    });
  }

  async #receipt(
    { operationId }: OperationAddress,
    request: AppRequest,
  ): Promise<Receipt> {
    const { receipt } = await this.#request(request, SubmitReplySchema);
    if (receipt.operationId !== operationId) throw this.#unexpected();
    return receipt;
  }

  /** Read an operation; the app answers sooner than `waitMs` once it settles. */
  async read(address: OperationAddress, waitMs: number): Promise<Operation> {
    const { operationId } = address;
    const { operation } = await this.#request({
      path: `${pathOf(address)}/${operationId}?waitMs=${waitMs}`,
      waitMs,
    }, OperationReplySchema);
    if (operation.operationId !== operationId) throw this.#unexpected();
    return operation;
  }

  async #request<S extends z.ZodType>(
    request: AppRequest,
    schema: S,
  ): Promise<z.output<S>> {
    const { status, text } = await this.#send(request);
    const body = this.#parse(text);
    this.#assertOk(status, body);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw this.#unexpected();
    return parsed.data;
  }

  async #send(
    { path, body, waitMs = 0 }: AppRequest,
  ): Promise<AppResponse> {
    const { token, timeoutMs, signal } = this.options;
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs + waitMs);
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set("Content-Type", "application/json");
    try {
      const response = await fetch(`${this.#base}${path}`, {
        method: body ? "POST" : "GET",
        headers,
        body: body && JSON.stringify(body),
        // A redirect could send the prompt somewhere else.
        redirect: "manual",
        signal: AbortSignal.any([signal, timeout]),
      });
      return { status: response.status, text: await this.#readText(response) };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof IncompatibleAppError) throw error;
      throw new UnavailableError(
        timeout.aborted
          ? `${this.#base} did not answer in ${timeoutMs + waitMs} ms.`
          : `Could not reach ${this.#base}: ${this.#clean(messageOf(error))}`,
      );
    }
  }

  async #readText({ body }: Response): Promise<string> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for await (const chunk of body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw new IncompatibleAppError(
          `${this.#base} sent more than ${MAX_RESPONSE_BYTES} bytes.`,
        );
      }
      chunks.push(chunk);
    }
    return await new Blob(chunks).text();
  }

  /** Parse a reply and remove the tokens from it; undefined when not JSON. */
  #parse(text: string): JsonValue | undefined {
    try {
      // Written out again first, so an escaped spelling of the token is caught.
      const body = JSON.stringify(JSON.parse(text) as JsonValue);
      const clean = this.#redact(
        body,
        (token) => JSON.stringify(token).slice(1, -1),
      );
      return JSON.parse(clean) as JsonValue;
    } catch {
      return undefined;
    }
  }

  /** Throw the error that says what the caller can do about a failure. */
  #assertOk(status: number, body: JsonValue | undefined): void {
    const envelope = EnvelopeSchema.safeParse(body).data;
    if (envelope && envelope.protocol !== PROTOCOL_VERSION) {
      throw new IncompatibleAppError(
        `The app at ${this.#base} speaks protocol ${envelope.protocol}, and this extension speaks ${PROTOCOL_VERSION}. Use the app that came with this version of the extension.`,
      );
    }
    const { code = "", message = `HTTP ${status}` } = envelope?.error ?? {};
    const detail = this.#clean(message);
    if (status === 401 || status === 403 || code === "token_not_configured") {
      throw new AuthError(
        `${this.#base} refused the token (${status}): ${detail}`,
      );
    }
    if (code === "operation_not_found") throw new UnknownOperationError(detail);
    if (status === 404) {
      throw new IncompatibleAppError(
        `There is no agent app at ${this.#base} (404). Check url.`,
      );
    }
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      throw new UnavailableError(`${this.#base} is unavailable: ${detail}`);
    }
    if (status >= 400 && envelope?.error) {
      throw new RefusedError(
        this.#clean(code),
        `${this.#base} refused the request: ${detail}`,
      );
    }
    if (status >= 300 && status < 400) {
      throw new IncompatibleAppError(
        `${this.#base} redirects elsewhere (${status}). Set url to the final address.`,
      );
    }
    if (!envelope || status >= 400) throw this.#unexpected();
  }

  #unexpected(): IncompatibleAppError {
    return new IncompatibleAppError(
      `${this.#base} sent a reply that is not a valid agent app response. Check that url points to the app, and that nothing in front of it answers instead.`,
    );
  }

  /** Make the app's own words fit for an error message. */
  #clean(text: string): string {
    return this.#redact(text)
      .replace(/\p{Cc}+/gu, " ")
      .slice(0, MAX_MESSAGE_LENGTH);
  }

  #redact(text: string, spell = (token: string) => token): string {
    const { token, codeToken } = this.options;
    return [token, codeToken].filter((secret) => secret !== undefined)
      .reduce(
        (clean, secret) => clean.replaceAll(spell(secret), "[redacted]"),
        text,
      );
  }
}

function pathOf({ provider, session }: OperationAddress): string {
  return `/v2/agents/${AGENT_PATHS[provider]}/${session}/operations`;
}
