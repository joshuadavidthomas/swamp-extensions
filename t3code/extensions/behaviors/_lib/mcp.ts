// SPDX-License-Identifier: MIT
/** MCP client for T3 Code's Streamable HTTP endpoint. @module */
import { z } from "npm:zod@4";
import { limitBytes, readText } from "./bytes.ts";
import { withDeadline } from "./deadline.ts";
import { T3AuthError, T3ToolError, T3TransportError } from "./errors.ts";
import type { JsonRecord, JsonValue } from "./schemas.ts";

/** Protocol revision T3 Code uses for clients with a session. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** Signature of `fetch`, injectable for tests. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Limits and transport shared by every HTTP request. */
export interface HttpOptions {
  url: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  fetch?: Fetch;
}

/** Connection settings for one MCP endpoint. */
export interface McpOptions extends HttpOptions {
  token: string;
  modeLimit?: string;
}

/** A text field, read as absent when it holds anything else. */
export const LenientText = z.string().optional().catch(undefined);

/** What a failure says about itself. */
const FailureDetail = z.object({
  code: z.unknown().optional(),
  message: z.unknown().optional(),
});
type JsonRpcId = string | number | null;
const JsonRpcId = z.union([z.string(), z.number(), z.null()]);
/** One JSON-RPC message from the server. */
const Message = z.object({
  id: JsonRpcId.optional().catch(undefined),
  method: LenientText,
  result: z.unknown().optional(),
  error: FailureDetail.optional().catch(undefined),
});
type Message = z.output<typeof Message>;
type JsonRpcParams =
  | {
    protocolVersion: string;
    capabilities: Record<string, never>;
    clientInfo: { name: string; version: string };
  }
  | { name: string; arguments: JsonRecord };
type JsonRpcNotification =
  | { method: string }
  | { id: JsonRpcId; result: Record<string, never> }
  | { id: JsonRpcId; error: { code: number; message: string } };
type JsonRpcMessage =
  | JsonRpcNotification
  | { id: number; method: string; params: JsonRpcParams };
/** What `tools/call` returns. */
const ToolResult = z.object({
  isError: z.boolean().catch(false),
  content: z.array(z.object({ text: LenientText }).catch({})).catch([]),
  structuredContent: z.unknown().optional(),
});
type ToolResult = z.output<typeof ToolResult>;
const HttpFailure = z.object({ error: z.string() });

/** Parse JSON text into one value or an array of them, skipping those that do not fit. */
export function parseEach<S extends z.ZodType>(
  schema: S,
  text: string,
): z.output<S>[] {
  const parsed = parseJson(text);
  if (parsed === undefined) return [];
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.flatMap((value) => {
    const result = schema.safeParse(value);
    return result.success ? [result.data] : [];
  });
}

/** Parse JSON, or return undefined when the text is not JSON. */
export function parseJson(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

function eventData(event: string): string {
  return event.split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
}

/** Yield the data of each server-sent event as it arrives. */
export async function* readEvents(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    // Hold a trailing CR back: its LF may open the next chunk.
    const events = pending.replace(/\r\n|\r(?!$)/g, "\n").split("\n\n");
    pending = events.pop() ?? "";
    yield* events.map(eventData).filter((data) => data !== "");
  }
  const last = eventData(pending.replaceAll("\r", "\n"));
  if (last !== "") yield last;
}

async function* readMessages(
  response: Response,
  maxBytes: number,
): AsyncGenerator<Message> {
  if (!response.body) return;
  const isStream = response.headers.get("content-type")
    ?.includes("text/event-stream");
  const label = "T3 Code response";
  const texts = isStream
    ? readEvents(limitBytes(response.body, maxBytes, label))
    : [await readText(response.body, maxBytes, label)];
  for await (const text of texts) {
    yield* parseEach(Message, text);
  }
}

function resultText({ content }: ToolResult): string {
  return content.find(({ text }) => text !== undefined)?.text ?? "";
}

function toolFailure(tool: string, result: ToolResult): T3ToolError {
  const text = resultText(result);
  const detail = FailureDetail.safeParse(result.structuredContent).data ??
    FailureDetail.safeParse(parseJson(text)).data;
  if (!detail) {
    return new T3ToolError(tool, "tool_error", text || "No detail was given.");
  }
  return new T3ToolError(
    tool,
    String(detail.code ?? "tool_error"),
    String(detail.message ?? text),
  );
}

/** Extract a tool's data, or throw the failure it reported. */
export function toolData(tool: string, reply: Message): unknown {
  const result = ToolResult.safeParse(reply.result).data;
  if (!result) {
    throw new T3TransportError(`${tool} returned an unreadable result.`);
  }
  if (result.isError) throw toolFailure(tool, result);
  return result.structuredContent ?? parseJson(resultText(result));
}

function safeErrorCode(text: string): string {
  const failure = HttpFailure.safeParse(parseJson(text)).data;
  if (!failure) return "";
  const code = failure.error.trim();
  return /^[a-zA-Z0-9_.:-]{1,64}$/.test(code) ? ` (${code})` : "";
}

async function rejectHttp(
  response: Response,
  describe: (text: string) => string,
  maxBytes: number,
): Promise<never> {
  const text = await readText(
    response.body,
    Math.min(65_536, maxBytes),
    "T3 Code error response",
  );
  const code = describe(text);
  if (response.status === 401 || response.status === 403) {
    throw new T3AuthError(
      `T3 Code refused the request (HTTP ${response.status}${code}). Check that the token is current and allows this access.`,
    );
  }
  throw new T3TransportError(
    `T3 Code answered HTTP ${response.status}${code}.`,
    response.status,
  );
}

/**
 * Send one request, refusing redirects. `describe` picks what an error body may
 * add to the failure, since the body itself could hold a credential.
 */
export async function fetchResponse(
  { url, maxResponseBytes, fetch: send = fetch }: HttpOptions,
  init: RequestInit,
  describe = safeErrorCode,
): Promise<Response> {
  let response: Response;
  try {
    // Redirects are refused so credentials never follow one to another host.
    response = await send(url, { ...init, redirect: "manual" });
  } catch (cause) {
    throw new T3TransportError(
      `Could not reach T3 Code at ${new URL(url).origin}.`,
      undefined,
      { cause },
    );
  }
  return response.ok
    ? response
    : await rejectHttp(response, describe, maxResponseBytes);
}

/** POST to a server path that carries its own authorization, without the token. */
export function postToServer(
  options: HttpOptions,
  path: string,
  init: Pick<RequestInit, "body" | "headers">,
): Promise<string> {
  const origin = new URL(options.url).origin;
  const url = new URL(path, origin);
  if (url.origin !== origin) {
    throw new T3TransportError("T3 Code returned a path on another origin.");
  }
  return withDeadline(
    { ...options, label: "T3 Code upload or webhook" },
    async (signal) => {
      const response = await fetchResponse(
        { ...options, url: url.href },
        { ...init, method: "POST", signal },
      );
      return await readText(
        response.body,
        options.maxResponseBytes,
        "T3 Code response",
      );
    },
  );
}

/** One MCP session, opened on first use and reused until closed. */
export class McpClient {
  readonly kind = "mcp";
  #session: string | null = null;
  #ready = false;
  #nextId = 1;

  constructor(private readonly options: McpOptions) {}

  /** Call a tool and return its structured result. */
  async callTool(tool: string, args: JsonRecord): Promise<unknown> {
    const call = async () => {
      if (!this.#ready) await this.#initialize();
      const params = { name: tool, arguments: args };
      return await this.#request("tools/call", params, tool);
    };
    try {
      return toolData(tool, await call());
    } catch (error) {
      if (!this.#sessionExpired(error)) throw error;
      this.#reset();
      return toolData(tool, await call());
    }
  }

  /** End the session. Failures are ignored because the work is already done. */
  async close(): Promise<void> {
    if (!this.#session) return;
    try {
      await withDeadline(
        { label: "Closing the session", timeoutMs: 5_000 },
        async (signal) => {
          const response = await fetchResponse(this.options, {
            method: "DELETE",
            headers: this.#headers(),
            signal,
          });
          await response.body?.cancel();
        },
      );
    } catch {
      // Best-effort session close; failures are ignored because the work is already done.
    }
    this.#reset();
  }

  #reset(): void {
    this.#session = null;
    this.#ready = false;
  }

  // A 404 for a known session means the request was never run.
  #sessionExpired(cause: unknown): boolean {
    return this.#session !== null && cause instanceof T3TransportError &&
      cause.status === 404;
  }

  async #initialize(): Promise<void> {
    await this.#request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "swamp-t3code", version: "1.0.0" },
    });
    await this.#notify({ method: "notifications/initialized" });
    this.#ready = true;
  }

  #headers(): Headers {
    const { token, modeLimit } = this.options;
    const headers = new Headers({
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    });
    if (this.#session) headers.set("mcp-session-id", this.#session);
    if (modeLimit) headers.set("T3-Mode-Limit", modeLimit);
    return headers;
  }

  async #post(
    message: JsonRpcMessage,
    signal: AbortSignal,
  ): Promise<Response> {
    const response = await fetchResponse(this.options, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      signal,
    });
    this.#session = response.headers.get("mcp-session-id") ?? this.#session;
    return response;
  }

  async #notify(message: JsonRpcNotification): Promise<void> {
    await withDeadline(
      { ...this.options, label: "T3 Code notification" },
      async (signal) => {
        const response = await this.#post(message, signal);
        await response.body?.cancel();
      },
    );
  }

  /** Send a request and await its result; `name` is what errors call it. */
  #request(
    method: string,
    params: JsonRpcParams,
    name = method,
  ): Promise<Message> {
    const id = this.#nextId++;
    const label = `T3 Code ${name}`;
    return withDeadline({ ...this.options, label }, async (signal) => {
      const response = await this.#post({ id, method, params }, signal);
      const reply = await this.#awaitReply(response, id);
      if (!reply) throw new T3TransportError(`${label} returned no reply.`);
      if (!reply.error) return reply;
      throw new T3ToolError(
        name,
        String(reply.error.code),
        String(reply.error.message),
      );
    });
  }

  async #awaitReply(
    response: Response,
    id: number,
  ): Promise<Message | undefined> {
    const messages = readMessages(response, this.options.maxResponseBytes);
    for await (const message of messages) {
      if (message.method !== undefined) {
        await this.#answerServer(message);
      } else if (message.id === id) {
        return message;
      }
    }
  }

  async #answerServer({ id, method }: Message): Promise<void> {
    if (id === undefined) return;
    await this.#notify(
      method === "ping"
        ? { id, result: {} }
        : { id, error: { code: -32601, message: "Method not found" } },
    );
  }
}
