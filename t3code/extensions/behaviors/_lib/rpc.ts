// SPDX-License-Identifier: MIT
/**
 * Client for T3 Code's environment API: HTTP routes, and the WebSocket RPCs
 * its own apps use.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import { T3AuthError, T3ToolError, T3TransportError } from "./errors.ts";
import {
  fetchResponse,
  type HttpOptions,
  LenientText,
  parseEach,
  parseJson,
} from "./mcp.ts";
import type { JsonRecord, JsonValue } from "./schemas.ts";

/** Orchestration protocol this client speaks; the server refuses any other. */
export const ORCHESTRATION_PROTOCOL_VERSION = "2";
const PROTOCOL_PARAM = "orchestrationProtocol";
const TICKET_PARAM = "wsTicket";
const REQUEST_ID = "1";

/** A name or code that is safe to repeat in an error. */
const SafeCode = z.string().regex(/^[a-zA-Z0-9_.:-]{1,64}$/).optional()
  .catch(undefined);
/**
 * The scope a refused request needed. `requiredScope` can name a broader scope,
 * which T3 Code keeps for clients that predate the narrower one.
 */
const MissingScope = { requiredScope: SafeCode, requiredPermission: SafeCode };
const missingScope = (
  { requiredScope, requiredPermission }: z.output<
    z.ZodObject<typeof MissingScope>
  >,
): string | undefined => requiredPermission ?? requiredScope;

/** Why the server refused a request, from the fixed codes in its error body. */
const HttpFailure = z.object({
  ...MissingScope,
  code: SafeCode,
  credentialFailureReason: SafeCode,
  reason: SafeCode,
});
/** A failure an RPC declares. */
const RpcFailure = z.object({
  _tag: SafeCode,
  ...MissingScope,
  message: LenientText,
  detail: LenientText,
  reason: LenientText,
});
type RpcFailure = z.output<typeof RpcFailure>;
/** Why a request failed: `Fail` carries the declared failure. */
const Cause = z.object({ _tag: LenientText, error: RpcFailure.catch({}) });
const CauseList = z.array(z.unknown()).transform((items) =>
  items.flatMap((item) => {
    const parsed = Cause.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  })
).catch([]);
/** How a request ended. */
const Exit = z.object({
  _tag: LenientText,
  value: z.unknown().optional(),
  cause: CauseList,
});
type Exit = z.output<typeof Exit>;
/** One message from the server. */
const Frame = z.object({
  _tag: LenientText,
  requestId: z.unknown().optional(),
  exit: Exit.optional().catch(undefined),
  values: z.array(z.unknown()).optional().catch(undefined),
});
type Frame = z.output<typeof Frame>;
const WireFrame = z.union([z.string(), z.instanceof(ArrayBuffer)]);
type WireFrame = z.output<typeof WireFrame>;
const TicketReply = z.object({ ticket: z.string().min(1) });

/** The parts of a WebSocket this client uses. */
export type Socket = Pick<
  WebSocket,
  "send" | "close" | "onopen" | "onmessage" | "onclose" | "onerror"
>;

/** Connection settings for one T3 Code server. */
export interface RpcOptions extends HttpOptions {
  token: string;
  /** Opens the socket; replaceable in tests. */
  openSocket?: (url: string) => Socket;
}

/** An HTTP request to the server. */
export interface HttpRequest {
  method?: "GET" | "POST";
  body?: Uint8Array<ArrayBuffer>;
  /** Set false for public routes, so the token is not sent. */
  authorize?: boolean;
}

/** Any reply value from an RPC or HTTP JSON route. */
export type RpcReply = JsonRecord | JsonValue | undefined;

/** What the behaviors need from a server connection. */
export interface ServerBackend {
  /** Call an RPC that replies once. */
  call<P extends object>(tag: string, payload: P): Promise<RpcReply>;
  /** Read the first value of an RPC that streams. */
  first<P extends object>(tag: string, payload: P): Promise<RpcReply>;
  /** Request an HTTP route and parse its JSON reply. */
  httpJson(path: string, request?: HttpRequest): Promise<RpcReply>;
}

/** Name why the server refused, from the fixed codes in its error body. */
function describeHttpError(text: string): string {
  const body = HttpFailure.safeParse(parseJson(text)).data;
  if (!body) return "";
  const scope = missingScope(body);
  const codes = [
    body.code,
    body.credentialFailureReason ?? body.reason,
    scope && `needs ${scope}`,
  ].filter((code) => code !== undefined);
  return codes.length ? ` (${codes.join(", ")})` : "";
}

/** Build the text of a declared failure without its cause or diagnostics. */
function failureDetail(error: RpcFailure, secrets: string[]): string {
  const text = [error.message, error.detail, error.reason]
    .find(Boolean);
  const safe = secrets.reduce(
    (result, secret) => result.replaceAll(secret, "***"),
    text ?? "No detail was given.",
  );
  return safe.slice(0, 500);
}

function declaredFailure(
  tag: string,
  error: RpcFailure,
  secrets: string[],
): Error {
  const code = error._tag ?? "rpc_error";
  if (code !== "EnvironmentAuthorizationError") {
    return new T3ToolError(tag, code, failureDetail(error, secrets));
  }
  const scope = missingScope(error) ?? "another scope";
  return new T3AuthError(
    `${tag} needs a token with ${scope}. Issue one with t3 auth session issue.`,
  );
}

/** Turn a failed exit into an error. Defects are not quoted: they can hold anything. */
function exitFailure(tag: string, exit: Exit, secrets: string[]): Error {
  const causes = exit.cause;
  const declared = causes.find(({ _tag }) => _tag === "Fail");
  if (declared) return declaredFailure(tag, declared.error, secrets);
  return causes.some(({ _tag }) => _tag === "Die")
    ? new T3ToolError(tag, "defect", "T3 Code hit an internal error.")
    : new T3ToolError(tag, "interrupted", "T3 Code stopped the request.");
}

/** Decode one frame, which holds one message or an array of them. */
function frameMessages(data: WireFrame): Frame[] {
  const text = data instanceof ArrayBuffer
    ? new TextDecoder().decode(data)
    : data;
  return parseEach(Frame, text);
}

function frameBytes(data: WireFrame): number {
  return data instanceof ArrayBuffer
    ? data.byteLength
    : new TextEncoder().encode(data).byteLength;
}

/** The socket closed before it opened, so the request was never sent. */
class SocketRefused extends Error {}

interface Exchange {
  tag: string;
  payload: object;
  stream: boolean;
  maxBytes: number;
  secrets: string[];
  signal: AbortSignal;
}

type OutgoingFrame =
  | {
    _tag: "Request";
    id: string;
    tag: string;
    payload: object;
    headers: [];
  }
  | { _tag: "Pong" }
  | { _tag: "Interrupt"; requestId: string };

/** Sends one request over a socket and waits for its reply. */
class Conversation {
  readonly #reply = Promise.withResolvers<RpcReply>();
  #received = 0;
  #sent = false;

  constructor(
    private readonly socket: Socket,
    private readonly exchange: Exchange,
  ) {}

  async run(): Promise<RpcReply> {
    const { socket, exchange: { signal } } = this;
    const abort = () => this.#reply.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    socket.onopen = () => this.#request();
    socket.onmessage = (event) => this.#receive(event);
    // An error is always followed by a close.
    socket.onerror = () => {};
    socket.onclose = () => this.#reply.reject(this.#closed());
    try {
      return await this.#reply.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
  }

  #request(): void {
    const { tag, payload } = this.exchange;
    this.#sent = true;
    this.#send({ _tag: "Request", id: REQUEST_ID, tag, payload, headers: [] });
  }

  #send(message: OutgoingFrame): void {
    this.socket.send(JSON.stringify(message));
  }

  #closed(): Error {
    if (!this.#sent) return new SocketRefused();
    return new T3TransportError(
      `T3 Code closed the connection before ${this.exchange.tag} replied. A change may still have been applied; check before retrying.`,
    );
  }

  #receive(event: MessageEvent): void {
    const { tag, maxBytes } = this.exchange;
    const decoded = WireFrame.safeParse(event.data);
    const data: WireFrame = decoded.success ? decoded.data : String(event.data);
    this.#received += frameBytes(data);
    if (this.#received > maxBytes) {
      this.#reply.reject(
        new T3TransportError(`${tag} reply exceeded ${maxBytes} bytes.`),
      );
      return;
    }
    frameMessages(data).forEach((message) => this.#handle(message));
  }

  #handle(message: Frame): void {
    if (message._tag === "Ping") return this.#send({ _tag: "Pong" });
    if (message._tag === "Defect") {
      const { tag } = this.exchange;
      return this.#reply.reject(
        new T3ToolError(tag, "defect", "T3 Code hit an internal error."),
      );
    }
    if (String(message.requestId) !== REQUEST_ID) return;
    if (message._tag === "Exit") this.#exit(message.exit);
    if (message._tag === "Chunk") this.#chunk(message.values);
  }

  #exit(exit: Exit | undefined): void {
    const { tag, secrets, stream } = this.exchange;
    if (!exit) {
      return this.#reply.reject(
        new T3TransportError(`${tag} returned an unreadable reply.`),
      );
    }
    if (exit._tag !== "Success") {
      return this.#reply.reject(exitFailure(tag, exit, secrets));
    }
    // A stream's values come in chunks; its exit carries none.
    this.#reply.resolve(stream ? null : exit.value as RpcReply);
  }

  #chunk(values: Frame["values"]): void {
    if (!this.exchange.stream || !values) return;
    this.#reply.resolve(values[0] as RpcReply);
    this.#send({ _tag: "Interrupt", requestId: REQUEST_ID });
  }
}

/** Calls one T3 Code server with a scoped access token. */
export class RpcClient implements ServerBackend {
  constructor(private readonly options: RpcOptions) {}

  /** Call an RPC that replies once. */
  call<P extends object>(tag: string, payload: P): Promise<RpcReply> {
    return this.#rpc(tag, payload, false);
  }

  /** Read the first value of an RPC that streams, then stop it. */
  first<P extends object>(tag: string, payload: P): Promise<RpcReply> {
    return this.#rpc(tag, payload, true);
  }

  /** Request an HTTP route and parse its JSON reply. */
  httpJson(path: string, request: HttpRequest = {}): Promise<RpcReply> {
    return withDeadline(
      { ...this.options, label: `T3 Code ${path}` },
      (signal) => this.#fetchJson(path, request, signal),
    );
  }

  #url(path: string): string {
    return new URL(path, new URL(this.options.url).origin).href;
  }

  async #fetchJson(
    path: string,
    { method = "GET", body, authorize = true }: HttpRequest,
    signal: AbortSignal,
  ): Promise<RpcReply> {
    const headers = new Headers({ accept: "application/json" });
    if (authorize) headers.set("authorization", `Bearer ${this.options.token}`);
    if (body) headers.set("content-type", "application/octet-stream");
    const response = await fetchResponse(
      { ...this.options, url: this.#url(path) },
      { method, headers, body, signal },
      describeHttpError,
    );
    const text = await readText(
      response.body,
      this.options.maxResponseBytes,
      "T3 Code response",
    );
    const parsed = parseJson(text);
    if (parsed !== undefined) return parsed;
    throw new T3TransportError(
      `T3 Code ${path} did not answer with JSON. Check that url is the server's address.`,
    );
  }

  #rpc<P extends object>(
    tag: string,
    payload: P,
    stream: boolean,
  ): Promise<RpcReply> {
    const { token, maxResponseBytes } = this.options;
    return withDeadline({ ...this.options, label: tag }, async (signal) => {
      const ticket = await this.#ticket(signal);
      signal.throwIfAborted();
      const conversation = new Conversation(this.#connect(ticket), {
        tag,
        payload,
        stream,
        signal,
        maxBytes: maxResponseBytes,
        secrets: [token, ticket],
      });
      try {
        return await conversation.run();
      } catch (error) {
        if (!(error instanceof SocketRefused)) throw error;
        throw await this.#explainRefusal(signal);
      }
    });
  }

  /** Trade the token for a short-lived ticket, so the token is never in a URL. */
  async #ticket(signal: AbortSignal): Promise<string> {
    const path = "/api/auth/websocket-ticket";
    const reply = await this.#fetchJson(path, { method: "POST" }, signal);
    const parsed = TicketReply.safeParse(reply);
    if (parsed.success) return parsed.data.ticket;
    throw new T3TransportError("T3 Code returned no WebSocket ticket.");
  }

  #connect(ticket: string): Socket {
    const url = new URL(this.#url("/ws"));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set(PROTOCOL_PARAM, ORCHESTRATION_PROTOCOL_VERSION);
    url.searchParams.set(TICKET_PARAM, ticket);
    const { openSocket = openWebSocket } = this.options;
    return openSocket(url.href);
  }

  /**
   * WebSocket failures hide the HTTP status, so ask again without upgrading.
   * T3 Code checks the protocol before the credential, so none is sent.
   */
  async #explainRefusal(signal: AbortSignal): Promise<Error> {
    const query = `${PROTOCOL_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
    const url = this.#url(`/ws?${query}`);
    try {
      const response = await fetchResponse({ ...this.options, url }, {
        signal,
      });
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof T3TransportError && error.status === 426) {
        return new T3TransportError(
          `T3 Code does not support orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION} (HTTP 426). Update T3 Code or this extension, whichever is older.`,
          426,
        );
      }
    }
    return new T3TransportError(
      "T3 Code refused the WebSocket connection. If a proxy is in front of it, check that the proxy forwards WebSocket upgrades to /ws.",
    );
  }
}

function openWebSocket(url: string): Socket {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  return socket;
}
