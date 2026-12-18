// SPDX-License-Identifier: MIT
/**
 * HTTP client for the pool app. Replies are untrusted: they are size-limited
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
} from "./errors.ts";
import { pause } from "./pause.ts";
import {
  EnvelopeSchema,
  type Info,
  InfoSchema,
  type JsonValue,
  LaunchesReplySchema,
  LaunchReplySchema,
  type LaunchState,
  PROTOCOL_VERSION,
  type Spec,
} from "./schemas.ts";

const MAX_RESPONSE_BYTES = 4_194_304;
const MAX_MESSAGE_LENGTH = 500;
/** Attempts at each request. All of them are safe to repeat. */
const ATTEMPTS = 4;

/** How to reach one app. */
export interface ClientOptions {
  url: string;
  token: string;
  /** Limit for one attempt. */
  timeoutMs: number;
  signal: AbortSignal;
}

/** A launch as the app takes it. */
export interface LaunchRequest {
  spec: Spec;
  workers: { id: string; workerToken: string; serverToken: string }[];
  serveHeaders?: string;
}

interface AppRequest {
  method: string;
  path: string;
  body?: object;
  /** Time the app may take on top of the usual limit. */
  extraMs?: number;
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

  /** Ask what is deployed. */
  async info(): Promise<Info> {
    return await this.#request({ method: "GET", path: "/v1/info" }, InfoSchema);
  }

  /** List the launches that have containers. */
  async launches(): Promise<LaunchState[]> {
    const request = { method: "GET", path: "/v1/launches" };
    return (await this.#request(request, LaunchesReplySchema)).launches;
  }

  /** Read a launch; undefined when the app knows none with this id. */
  async read(id: string): Promise<LaunchState | undefined> {
    const request = { method: "GET", path: `/v1/launches/${id}` };
    try {
      return (await this.#request(request, LaunchReplySchema)).launch;
    } catch (error) {
      const unknown = error instanceof RefusedError &&
        error.code === "launch_not_found";
      if (unknown) return undefined;
      throw error;
    }
  }

  /** Start a launch. Sending the same one again starts nothing new. */
  async launch(id: string, body: LaunchRequest): Promise<LaunchState> {
    const path = `/v1/launches/${id}`;
    // Starting a container takes the app a few seconds.
    const request = { method: "PUT", path, body, extraMs: 30_000 };
    return (await this.#request(request, LaunchReplySchema)).launch;
  }

  /** Stop a launch; the answer comes when its containers are gone. */
  async stop(id: string, graceMs: number): Promise<LaunchState> {
    const path = `/v1/launches/${id}?graceMs=${graceMs}`;
    const request = { method: "DELETE", path, extraMs: graceMs + 10_000 };
    return (await this.#request(request, LaunchReplySchema)).launch;
  }

  async #request<S extends z.ZodType>(
    request: AppRequest,
    schema: S,
  ): Promise<z.output<S>> {
    for (let attempt = 1;; attempt++) {
      try {
        return await this.#attempt(request, schema);
      } catch (error) {
        const again = error instanceof UnavailableError && attempt < ATTEMPTS;
        if (!again) throw error;
        await pause(500 * 2 ** (attempt - 1), this.options.signal);
      }
    }
  }

  async #attempt<S extends z.ZodType>(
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
    { method, path, body, extraMs = 0 }: AppRequest,
  ): Promise<AppResponse> {
    const { token, timeoutMs, signal } = this.options;
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs + extraMs);
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set("Content-Type", "application/json");
    try {
      const response = await fetch(`${this.#base}${path}`, {
        method,
        headers,
        body: body && JSON.stringify(body),
        // A redirect could send the tokens somewhere else.
        redirect: "manual",
        signal: AbortSignal.any([signal, timeout]),
      });
      return { status: response.status, text: await this.#readText(response) };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof IncompatibleAppError) throw error;
      throw new UnavailableError(
        timeout.aborted
          ? `${this.#base} did not answer in ${timeoutMs + extraMs} ms.`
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

  /** Parse a reply and remove the token from it; undefined when not JSON. */
  #parse(text: string): JsonValue | undefined {
    try {
      // Written out again first, so an escaped spelling of the token is caught.
      const body = JSON.stringify(JSON.parse(text) as JsonValue);
      const token = JSON.stringify(this.options.token).slice(1, -1);
      return JSON.parse(body.replaceAll(token, "[redacted]")) as JsonValue;
    } catch {
      return undefined;
    }
  }

  /** Throw the error that says what the caller can do about a failure. */
  #assertOk(status: number, body: JsonValue | undefined): void {
    const envelope = EnvelopeSchema.safeParse(body).data;
    if (envelope && envelope.protocol !== PROTOCOL_VERSION) {
      throw new IncompatibleAppError(
        `The app at ${this.#base} speaks protocol ${envelope.protocol}, and this extension speaks ${PROTOCOL_VERSION}. Run deploy to replace it.`,
      );
    }
    const { code = "", message = `HTTP ${status}` } = envelope?.error ?? {};
    const detail = this.#clean(message);
    if (status === 401 || status === 403 || code === "token_not_configured") {
      throw new AuthError(
        `${this.#base} refused the token (${status}): ${detail}`,
      );
    }
    if (status >= 400 && status < 500 && envelope?.error) {
      throw new RefusedError(
        this.#clean(code),
        `${this.#base} refused the request: ${detail}`,
      );
    }
    if (status === 404) {
      throw new IncompatibleAppError(
        `There is no pool app at ${this.#base} (404). Check url, or run deploy.`,
      );
    }
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      throw new UnavailableError(`${this.#base} is unavailable: ${detail}`);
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
      `${this.#base} sent a reply that is not a valid pool app response. Check that url points to the app, and that nothing in front of it answers instead.`,
    );
  }

  /** Make the app's own words fit for an error message. */
  #clean(text: string): string {
    return text.replaceAll(this.options.token, "[redacted]")
      .replace(/\p{Cc}+/gu, " ")
      .slice(0, MAX_MESSAGE_LENGTH);
  }
}
