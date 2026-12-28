// SPDX-License-Identifier: MIT
/** Shared HTTP, output, and method boundaries for the Sprites API. @module */
import { z } from "npm:zod@4.4.3";

/** Dated API version this client implements, sent so a new provider default cannot change it. */
export const SPRITES_API_VERSION = "2026-01-09";
/** Request header that selects the API version. */
export const SPRITES_API_VERSION_HEADER = "Sprites-Api-Version";

export const Environment = z.record(z.string(), z.string()).meta({
  sensitive: true,
});
export function requireComplete<T extends { type: string }>(
  events: T[],
  operation: string,
): T[] {
  if (!events.some((event) => event.type === "complete")) {
    throw new Error(
      `Sprites ${operation} progress ended without a complete event; no output was saved.`,
    );
  }
  return events;
}

/** Binary input accepts text or base64; it never reads paths on the Swamp host. */
export const Input = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({ kind: z.literal("base64"), base64: z.base64() }),
]);
/** Resolve input bytes without text conversion of binary artifacts. */
export function inputBytes(
  input: z.output<typeof Input> | undefined,
): Uint8Array<ArrayBuffer> {
  if (!input) return new Uint8Array();
  return input.kind === "text"
    ? new TextEncoder().encode(input.text)
    : Uint8Array.fromBase64(input.base64);
}

/** Credentials and transport limits shared by organization-scoped models. */
export const AuthSchema = z.object({
  token: z.string().meta({ sensitive: true }).min(1).regex(
    /^[\x21-\x7e]+$/,
    "Use a bearer token without spaces or control characters.",
  ).describe(
    "Organization token; use a vault reference.",
  ),
  baseUrl: z.url({ protocol: /^https$/, error: "Use an HTTPS API endpoint." })
    .default("https://api.sprites.dev"),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).default(300_000),
  maxResponseBytes: z.number().int().min(1).max(1_073_741_824).default(
    67_108_864,
  ),
});
/** Organization authentication and request limits. */
export type Auth = z.output<typeof AuthSchema>;
/** Minimal resource handle supplied by Swamp. */
export type Handle = { name: string };
/** JSON-serializable resource payload written to Swamp storage. */
export type ResourceData = z.output<z.ZodObject>;
/** Argument type for methods that declare an empty z.object({}) contract. */
export type EmptyArgs = Record<string, never>;
/** Swamp method boundary; only fields used by this extension are declared. */
export type Context<G extends Auth = Auth> = {
  globalArgs: G;
  signal: AbortSignal;
  logger: { info(message: string, ...args: unknown[]): void };
  writeResource(
    spec: string,
    name: string,
    data: ResourceData,
  ): Promise<Handle>;
  readResource(name: string): Promise<unknown>;
  deleteResource(name: string): Promise<void>;
  createFileWriter(
    spec: string,
    name: string,
  ): { writeAll(data: Uint8Array): Promise<Handle> };
};
/** Method result returned to Swamp. */
export type Result = { dataHandles: Handle[] };
/** Query values retain repeated parameters such as exec cmd and env. */
export type Query = Record<
  string,
  string | number | boolean | string[] | undefined
>;
/** HTTP errors retain the request location and status without response payloads. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly method: string,
    public readonly path: string,
    public readonly retryAfter: string | null = null,
  ) {
    super(`Sprites ${method} ${path} returned HTTP ${status}`);
  }
}
/** Encode one path segment, rejecting dot segments that URL resolution would collapse. */
export function segment(value: string): string {
  if (!value || value === "." || value === "..") {
    throw new Error(
      "A resource identifier must not be empty or a dot segment.",
    );
  }
  return encodeURIComponent(value);
}
/** Construct an API URL with explicitly encoded query parameters. */
export function apiUrl(auth: Auth, path: string, query: Query = {}): URL {
  const url = new URL(path, auth.baseUrl);
  if (url.origin !== new URL(auth.baseUrl).origin) {
    throw new Error("API paths must stay on the configured origin.");
  }
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      url.searchParams.append(key, String(item));
    }
  }
  return url;
}
/** Fetch exactly once. Mutations are never automatically replayed. */
export async function request(
  ctx: Pick<Context, "globalArgs" | "signal">,
  method: string,
  path: string,
  options: {
    query?: Query;
    json?: unknown;
    bytes?: Uint8Array<ArrayBuffer>;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  headers.set("authorization", `Bearer ${ctx.globalArgs.token}`);
  headers.set(SPRITES_API_VERSION_HEADER, SPRITES_API_VERSION);
  if (options.json !== undefined) {
    headers.set("content-type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(apiUrl(ctx.globalArgs, path, options.query), {
      method,
      headers,
      redirect: "error",
      body: options.json !== undefined
        ? JSON.stringify(options.json)
        : options.bytes,
      signal: AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(ctx.globalArgs.timeoutMs),
      ]),
    });
  } catch {
    ctx.signal.throwIfAborted();
    throw new Error(
      `Sprites ${method} ${path} failed before receiving a response; the server may have accepted the operation. Inspect its state before retrying.`,
    );
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Best-effort body cancel before throwing the HTTP status error.
    }
    throw new ApiError(
      response.status,
      method,
      path,
      response.headers.get("retry-after"),
    );
  }
  return response;
}

/** A response size violation is permanent and must not be retried. */
export class ResponseLimitError extends Error {}
/** Invalid response bodies are permanent and must not be retried. */
export class InvalidResponseError extends Error {}
/** Consume a response with a byte limit; exceeding the limit fails rather than truncating data. */
export async function responseBytes(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > limit) {
        throw new ResponseLimitError(
          `Sprites response exceeds maxResponseBytes (${limit}); no complete output was saved.`,
        );
      }
      chunks.push(next.value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Best-effort stream cancel before releasing the reader lock.
    }
    reader.releaseLock();
  }
  return concatenate(chunks);
}
/** Read and validate a JSON response without including payloads in validation errors. */
export async function jsonRequest<S extends z.ZodType>(
  ctx: Pick<Context, "globalArgs" | "signal">,
  method: string,
  path: string,
  schema: S,
  options: Parameters<typeof request>[3] & { budget?: { remaining: number } } =
    {},
): Promise<z.output<S>> {
  const { budget, ...requestOptions } = options;
  const response = await request(ctx, method, path, requestOptions);
  const bytes = await responseBytes(
    response,
    budget?.remaining ?? ctx.globalArgs.maxResponseBytes,
  );
  if (budget) budget.remaining -= bytes.length;
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw new InvalidResponseError(
      `Sprites ${method} ${path} returned an invalid JSON response.`,
    );
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 8).map((issue) => {
      const field = sanitize(
        issue.path.map(String).join("."),
        ctx.globalArgs.token,
        200,
      );
      return `${field || "response"}: ${issue.code}`;
    }).join("; ");
    let rootType = "object";
    if (decoded === null) rootType = "null";
    else if (Array.isArray(decoded)) rootType = "array";
    else if (z.string().safeParse(decoded).success) rootType = "string";
    else if (z.number().safeParse(decoded).success) rootType = "number";
    else if (z.boolean().safeParse(decoded).success) rootType = "boolean";
    throw new InvalidResponseError(
      `Sprites ${method} ${path} returned an invalid JSON response for its schema (root ${rootType}; ${issues}).`,
    );
  }
  return parsed.data;
}
/** Consume a successful operation whose response body has no public contract. */
export async function emptyRequest(
  ctx: Pick<Context, "globalArgs" | "signal">,
  method: string,
  path: string,
  options: Parameters<typeof request>[3] = {},
): Promise<void> {
  const response = await request(ctx, method, path, options);
  await response.body?.cancel();
}
class WithHandles<T> {
  constructor(
    readonly data: T,
    readonly handles: Handle[],
  ) {}
}

export function withHandles<T>(data: T, handles: Handle[]): WithHandles<T> {
  return new WithHandles(data, handles);
}

/** Run one model method with shared logging, output validation, and handle ordering. */
export async function runMethod<O extends z.ZodObject>(
  ctx: Context,
  operationName: string,
  spec: string,
  output: O,
  operation: () => Promise<z.input<O> | WithHandles<z.input<O>>>,
): Promise<Result>;
export async function runMethod(
  ctx: Context,
  operationName: string,
  output: null,
  operation: () => Promise<void | WithHandles<void>>,
): Promise<Result>;
export async function runMethod<O extends z.ZodObject>(
  ctx: Context,
  operationName: string,
  ...definition:
    | [output: null, operation: () => Promise<void | WithHandles<void>>]
    | [
      spec: string,
      output: O,
      operation: () => Promise<z.input<O> | WithHandles<z.input<O>>>,
    ]
): Promise<Result> {
  const operation = definition.length === 2 ? definition[1] : definition[2];
  ctx.logger.info("Starting {operation}", { operation: operationName });
  const result = await operation();
  const wrapped = result instanceof WithHandles;
  const data = wrapped ? result.data : result;
  const dataHandles = wrapped ? [...result.handles] : [];
  ctx.signal.throwIfAborted();
  if (definition.length === 3) {
    const [spec, output] = definition;
    dataHandles.push(await ctx.writeResource(spec, spec, output.parse(data)));
  }
  ctx.logger.info("Finished {operation}", { operation: operationName });
  return { dataHandles };
}

/** One deadline for an operation: the method signal joined with timeoutMs. */
export type Deadline = {
  signal: AbortSignal;
  check(message: string): void;
  remainingMs(): number;
  dispose(): void;
};

/** One deadline for an operation: the method signal joined with timeoutMs. */
export function deadline(
  ctx: Pick<Context, "signal" | "globalArgs">,
): Deadline {
  const expiresAt = performance.now() + ctx.globalArgs.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.globalArgs.timeoutMs);
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  const remainingMs = (): number => Math.max(0, expiresAt - performance.now());
  return {
    signal,
    check(message) {
      if (signal.aborted || remainingMs() === 0) throw new Error(message);
    },
    remainingMs,
    dispose() {
      clearTimeout(timer);
    },
  };
}
const StreamErrorEvent = z.union([
  z.object({ type: z.literal("error") }),
  z.object({ error: z.unknown() }).refine((event) => Boolean(event.error)),
]);
/** Only a short machine-readable class is safe to repeat; the error text is not. */
const StreamErrorCode = z.object({
  code: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
});

/** Decode complete NDJSON streams, including errors carried in a successful HTTP response. */
export async function ndjson<S extends z.ZodType>(
  ctx: Pick<Context, "globalArgs" | "signal">,
  method: string,
  path: string,
  schema: S,
  options: Parameters<typeof request>[3] = {},
): Promise<z.output<S>[]> {
  const response = await request(ctx, method, path, options);
  const bytes = await responseBytes(response, ctx.globalArgs.maxResponseBytes);
  const events: z.output<S>[] = [];
  for (
    const line of new TextDecoder("utf-8", { fatal: true }).decode(bytes).split(
      "\n",
    )
  ) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Sprites ${path} returned malformed NDJSON.`);
    }
    if (StreamErrorEvent.safeParse(value).success) {
      const { data } = StreamErrorCode.safeParse(value);
      throw new Error(
        `Sprites ${path} reported an error in its progress stream${
          data ? ` (${data.code})` : ""
        }.`,
      );
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`Sprites ${path} returned an invalid progress event.`);
    }
    events.push(parsed.data);
  }
  return events;
}

/** Assemble binary chunks without text conversion. */
export function concatenate(chunks: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    chunks.reduce((size, chunk) => size + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function decodeFrame<S extends z.ZodType>(
  bytes: Uint8Array,
  schema: S,
  error: string,
): z.output<S> {
  try {
    return schema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } catch {
    throw new Error(error);
  }
}

/** Redact credentials and flatten unsafe characters in bounded diagnostics. */
export function sanitize(text: string, token: string, limit: number): string {
  return text.replaceAll(token, "[redacted]").replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    " ",
  ).slice(0, limit);
}
