// SPDX-License-Identifier: MIT
/** The Worker: authentication, then routing to the Pi agent object. @module */
import { routeAgentRequest } from "agents/routing";
import { authenticate } from "./auth.ts";
import {
  AGENTS_PREFIX,
  ApiError,
  failure,
  IdSchema,
  INFO_PATH,
  reply,
} from "./protocol.ts";

export { PiAgent } from "./pi.ts";
export { WorkspaceProxy, WorkspaceServiceProxy } from "@cloudflare/computer";

/** The Durable Object class of the one agent. */
const CLASSES: ReadonlySet<string> = new Set(["PiAgent"]);

/** Refuse a route the SDK matched unless it leads to an agent session. */
function checkRoute(route: { className: string; name: string }): void {
  if (!CLASSES.has(route.className)) {
    throw new ApiError(404, "route_not_found", "No such agent.");
  }
  if (!IdSchema.safeParse(route.name).success) {
    throw new ApiError(400, "invalid_request", "Bad session name.");
  }
}

async function handle(request: Request, env: Env): Promise<Response> {
  await authenticate(request, env.AGENT_TOKEN);
  const { pathname } = new URL(request.url);
  if (pathname === INFO_PATH && request.method === "GET") {
    return reply({
      app: "@josh/cloudflare-agents",
      version: env.VERSION.id,
      providers: { pi: { defaultModel: env.PI_MODEL } },
    });
  }
  const response = await routeAgentRequest(request, env, {
    prefix: AGENTS_PREFIX,
    onBeforeRequest: (_request, route) => checkRoute(route),
    onBeforeConnect: (_request, route) => {
      checkRoute(route);
      throw new ApiError(
        400,
        "websocket_not_supported",
        "This app has no WebSocket routes.",
      );
    },
  });
  // The SDK answers an agent it has no binding for in plain text.
  const unmatched = response?.status === 400 &&
    !response.headers.get("Content-Type")?.startsWith("application/json");
  if (!response || unmatched) {
    throw new ApiError(404, "route_not_found", "No such route.");
  }
  return response;
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      return failure(error);
    }
  },
} satisfies ExportedHandler<Env>;
