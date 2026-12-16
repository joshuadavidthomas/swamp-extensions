// SPDX-License-Identifier: MIT
/** Method plumbing for behaviors that use T3 Code's environment API. @module */
import { z } from "npm:zod@4";
import type { BehaviorContext, DataHandle, MethodResult } from "./behavior.ts";
import { now } from "./behavior.ts";
import { T3CodeError, T3TransportError } from "./errors.ts";
import { slugify } from "./prompts.ts";
import { parseReply } from "./reply.ts";
import { RpcClient, type RpcReply, type ServerBackend } from "./rpc.ts";
import { JsonObject, type JsonRecord } from "./schemas.ts";

/**
 * Global arguments of the behaviors that need a scoped token. They repeat
 * these as literals; the contract test keeps them equal.
 */
export const ServerConnectionSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).describe(
    "T3 Code server address, such as https://t3.example.com. Use HTTPS outside a trusted network.",
  ),
  token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true }).describe(
    "Access token from t3 auth session issue; use a vault reference. MCP tokens do not work here.",
  ),
  timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
    .describe("Limit for each request."),
  maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
    .default(16_777_216).describe("Largest response to accept, in bytes."),
});
/** Parsed connection settings for the environment API. */
export type ServerConnection = z.output<typeof ServerConnectionSchema>;

/** Method context of the behaviors that use the environment API. */
export interface ServerContext
  extends Omit<BehaviorContext, "globalArgs" | "t3Client"> {
  globalArgs: ServerConnection;
  /** Test seam that replaces the configured connection. */
  t3Server?: ServerBackend;
}

/** Looks up a resource's schema, which also lists the fields to keep. */
export type SchemaOf<R extends JsonRecord = JsonRecord> = (
  spec: string,
) => z.ZodType<R>;

/** Build a stored record's name from its kind and an id. */
export const recordName = (kind: string, id: string): string =>
  `${kind}-${slugify(id, 128)}`;

/** Run one method against the server and report the records it stores. */
export async function withServer(
  ctx: ServerContext,
  action: string,
  run: (server: ServerBackend) => Promise<DataHandle | DataHandle[]>,
): Promise<MethodResult> {
  ctx.logger.info("T3 Code: starting {action}", { action });
  const server = ctx.t3Server ??
    new RpcClient({ ...ctx.globalArgs, signal: ctx.signal });
  const dataHandles = [await run(server)].flat();
  ctx.logger.info("T3 Code: finished {action}", { action });
  return { dataHandles };
}

/** Validate a reply, keeping only the fields its resource declares. */
export function keepDeclared<T extends JsonRecord>(
  source: string,
  schema: z.ZodType<T>,
  reply: RpcReply,
): T {
  const parsedReply = JsonObject.safeParse(reply);
  const record = parsedReply.success ? parsedReply.data : {};
  const parsed = parseReply(schema, { ...record, updatedAt: now() });
  if (parsed.success) return parsed.data;
  throw new T3TransportError(
    `${source} returned an unexpected result: ${parsed.error.message}`,
  );
}

/** Store a record that needs a vault; `failure` says what to do without one. */
export async function storeSecret(
  ctx: Pick<BehaviorContext, "writeResource">,
  spec: string,
  name: string,
  record: JsonRecord,
  failure: string,
): Promise<DataHandle> {
  try {
    return await ctx.writeResource(spec, name, record);
  } catch {
    // The cause is dropped because it could quote the secret.
    throw new T3CodeError(`${failure} Check that the repository has a vault.`);
  }
}

/** How to call one RPC and store its reply. */
export interface RpcMethod<A extends object, R extends JsonRecord> {
  tag: string;
  spec: string;
  /** Stored name; the spec by default. */
  name?: (args: A) => string;
  /** Build the request from the method's arguments. */
  payload?: (args: A) => object;
  /** Transform the reply before undeclared fields are dropped. */
  prepare?: (reply: JsonRecord | null, args: A) => RpcReply;
  /** Read one value of a streaming RPC. */
  stream?: boolean;
  /** Fail the method after its record is stored. */
  check?: (record: R) => void;
}

/** Build a method that calls one RPC and stores what it returns. */
export function rpcMethod<A extends object, R extends JsonRecord>(
  schemaOf: SchemaOf<R>,
  method: RpcMethod<A, R>,
) {
  const {
    tag,
    spec,
    name = () => spec,
    payload = (args) => args,
    prepare = (reply) => reply,
  } = method;
  return (args: A, ctx: ServerContext): Promise<MethodResult> =>
    withServer(ctx, tag, async (server) => {
      const reply = await server[method.stream ? "first" : "call"](
        tag,
        payload(args),
      );
      const parsedReply = JsonObject.safeParse(reply);
      const record = keepDeclared(
        tag,
        schemaOf(spec),
        prepare(parsedReply.success ? parsedReply.data : null, args),
      );
      const handle = await ctx.writeResource(spec, name(args), record);
      method.check?.(record);
      return handle;
    });
}
