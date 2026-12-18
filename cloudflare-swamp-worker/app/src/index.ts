// SPDX-License-Identifier: MIT
/**
 * The Worker: authentication, then the routes of the control API.
 *
 *   GET    /v1/info
 *   GET    /v1/launches?all=true
 *   GET    /v1/launches/:id
 *   PUT    /v1/launches/:id
 *   DELETE /v1/launches/:id?graceMs=10000
 *
 * @module
 */
import type { z } from "zod";
import { authenticate } from "./auth.ts";
import {
  ApiError,
  failure,
  IdSchema,
  LaunchRequestSchema,
  MAX_BODY_BYTES,
  reply,
} from "./protocol.ts";

export { Pool } from "./pool.ts";
export { WorkerContainer } from "./worker.ts";

const MAX_GRACE_MS = 20_000;

async function readBody<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new ApiError(413, "too_large", "The request is too large.");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_request", "The request is not JSON.");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // Names the fields only: the values can be tokens.
    const fields = parsed.error.issues.map(({ path, code }) =>
      `${path.join(".") || "body"} (${code})`
    );
    throw new ApiError(
      400,
      "invalid_request",
      `Not valid: ${fields.slice(0, 5).join(", ")}.`,
    );
  }
  return parsed.data;
}

async function handle(request: Request, env: Env): Promise<Response> {
  await authenticate(request, env.POOL_TOKEN);
  const { pathname, searchParams } = new URL(request.url);
  const pool = env.Pool.getByName("pool");
  const route = `${request.method} ${pathname}`;

  if (route === "GET /v1/info") {
    return reply({
      app: env.APP,
      swampVersion: env.SWAMP_VERSION,
      codexVersion: env.CODEX_VERSION,
      claudeVersion: env.CLAUDE_VERSION,
      maxWorkers: Number(env.MAX_WORKERS),
      activeWorkers: await pool.active(),
    });
  }
  if (route === "GET /v1/launches") {
    const all = searchParams.get("all") === "true";
    return reply({ launches: await pool.list(all) });
  }

  const [, name] = /^\/v1\/launches\/([^/]+)$/.exec(pathname) ?? [];
  if (name === undefined) {
    throw new ApiError(404, "route_not_found", "No such route.");
  }
  const id = IdSchema.safeParse(name).data;
  if (!id) throw new ApiError(400, "invalid_request", "Not a valid id.");

  switch (request.method) {
    case "GET": {
      const launch = await pool.read(id);
      if (!launch) {
        throw new ApiError(404, "launch_not_found", "No launch has this id.");
      }
      return reply({ launch });
    }
    case "PUT": {
      const body = await readBody(request, LaunchRequestSchema);
      const result = await pool.launch(id, body);
      if ("refused" in result) {
        const { status, code, message } = result.refused;
        throw new ApiError(status, code, message);
      }
      return reply(result, result.accepted ? 201 : 200);
    }
    case "DELETE": {
      const grace = Number(searchParams.get("graceMs") ?? 0);
      if (!(grace >= 0 && grace <= MAX_GRACE_MS)) {
        throw new ApiError(400, "invalid_request", "Not a valid graceMs.");
      }
      return reply({ launch: await pool.stop(id, grace) });
    }
    default:
      throw new ApiError(405, "method_not_allowed", "No such method here.");
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      return failure(error as Error);
    }
  },
} satisfies ExportedHandler<Env>;
