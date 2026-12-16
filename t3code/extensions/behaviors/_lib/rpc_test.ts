// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3AuthError, T3ToolError, T3TransportError } from "./errors.ts";
import { RpcClient, type RpcOptions } from "./rpc.ts";
import type { JsonValue } from "./schemas.ts";

const TOKEN = "test-token";
const TICKET = "ticket/+&=1";

// deno-lint-ignore no-explicit-any
type Message = any;

interface Server {
  /** Answers HTTP routes other than the ticket; undefined falls through. */
  http?: (request: Request) => Response | Promise<Response> | undefined;
  /** Replies to each client message. */
  message?: (message: Message, socket: WebSocket) => void;
}

interface Seen {
  requests: { method: string; url: URL; headers: Headers }[];
  messages: Message[];
  closed: Promise<void>;
}

const success = (
  value: JsonValue | undefined,
  requestId: string | number = "1",
) => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Success", value },
});
const failure = (...cause: unknown[]) => ({
  _tag: "Exit",
  requestId: "1",
  exit: { _tag: "Failure", cause },
});
const reply = (...messages: unknown[]): Server => ({
  message: (message, socket) => {
    if (message._tag !== "Request") return;
    messages.forEach((each) => socket.send(JSON.stringify(each)));
  },
});

/** Serve a mock environment on loopback for one test. */
async function withServer(
  { http, message }: Server,
  test: (client: RpcClient, seen: Seen) => Promise<void>,
  overrides: Partial<RpcOptions> = {},
): Promise<void> {
  const closed = Promise.withResolvers<void>();
  const seen: Seen = { requests: [], messages: [], closed: closed.promise };
  const upgrade = (request: Request) => {
    const { socket, response } = Deno.upgradeWebSocket(request);
    socket.onmessage = ({ data }) => {
      const parsed = JSON.parse(data);
      seen.messages.push(parsed);
      message?.(parsed, socket);
    };
    socket.onclose = () => closed.resolve();
    return response;
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const url = new URL(request.url);
      const { method } = request;
      // Copied because an upgraded request can no longer be read.
      const headers = new Headers(request.headers);
      seen.requests.push({ method, url, headers });
      const answer = await http?.(request);
      if (answer) return answer;
      if (url.pathname === "/api/auth/websocket-ticket") {
        return Response.json({
          ticket: TICKET,
          expiresAt: "2026-12-15T00:05:00.000Z",
        });
      }
      if (headers.get("upgrade") === "websocket") return upgrade(request);
      return new Response(null, { status: 401 });
    },
  );
  const client = new RpcClient({
    // The MCP endpoint's path is dropped: every route starts at the origin.
    url: `http://127.0.0.1:${server.addr.port}/mcp`,
    token: TOKEN,
    timeoutMs: 2_000,
    maxResponseBytes: 10_000,
    ...overrides,
  });
  try {
    await test(client, seen);
  } finally {
    await server.shutdown();
  }
}

/** Assert that no credential appears anywhere in an error. */
function assertSecretSafe(error: Error, ...others: string[]): void {
  const text = Deno.inspect(error) + Deno.inspect(error.cause);
  for (const secret of [TOKEN, TICKET, encodeURIComponent(TICKET), ...others]) {
    assertEquals(text.includes(secret), false, secret);
  }
}

Deno.test("a call mints a ticket, upgrades, and sends one request", async () => {
  await withServer(reply(success({ ok: true })), async (client, seen) => {
    const result = await client.call("server.demo", { n: 1 });
    assertEquals(result, { ok: true });
    await seen.closed;

    const [ticket, socket] = seen.requests;
    assertEquals(ticket.method, "POST");
    assertEquals(ticket.url.pathname, "/api/auth/websocket-ticket");
    assertEquals(ticket.headers.get("authorization"), `Bearer ${TOKEN}`);
    assertEquals(socket.url.pathname, "/ws");
    assertEquals([...socket.url.searchParams], [
      ["orchestrationProtocol", "2"],
      ["wsTicket", TICKET],
    ]);
    assertEquals(socket.headers.get("authorization"), null);
    assertEquals(seen.messages, [{
      _tag: "Request",
      id: "1",
      tag: "server.demo",
      payload: { n: 1 },
      headers: [],
    }]);
  });
});

Deno.test("heartbeats, other requests, and batched frames are handled", async () => {
  await withServer({
    message: (message, socket) => {
      const send = (value: JsonValue) => socket.send(JSON.stringify(value));
      if (message._tag === "Request") {
        send({ _tag: "Pong" });
        send(success("other", "2"));
        send({ _tag: "Ping" });
      }
      if (message._tag === "Pong") send([{ _tag: "Pong" }, success("mine", 1)]);
    },
  }, async (client, seen) => {
    assertEquals(await client.call("server.demo", {}), "mine");
    assertEquals(seen.messages.map(({ _tag }) => _tag), ["Request", "Pong"]);
  });
});

Deno.test("binary frames are read", async () => {
  await withServer({
    message: (_message, socket) =>
      socket.send(new TextEncoder().encode(JSON.stringify(success("é")))),
  }, async (client) => {
    assertEquals(await client.call("server.demo", {}), "é");
  });
});

Deno.test("first takes one value from a stream and stops it", async () => {
  const chunk = { _tag: "Chunk", requestId: "1", values: [{ n: 1 }, { n: 2 }] };
  await withServer(reply(chunk), async (client, seen) => {
    assertEquals(await client.first("server.stream", {}), { n: 1 });
    await seen.closed;
    assertEquals(seen.messages.at(-1), { _tag: "Interrupt", requestId: "1" });
  });
});

Deno.test("a stream that ends empty gives null", async () => {
  await withServer(reply(success(undefined)), async (client) => {
    assertEquals(await client.first("server.stream", {}), null);
  });
});

Deno.test("declared failures keep their tag and reason, not their cause", async () => {
  const error = {
    _tag: "DeviceOperationError",
    reason: `failed for ${TOKEN}`,
    cause: { stack: "/private/path" },
    diagnostics: "/private/path",
  };
  await withServer(reply(failure({ _tag: "Fail", error })), async (client) => {
    const thrown = await assertRejects(
      () => client.call("device.open", {}),
      T3ToolError,
      "device.open failed (DeviceOperationError): failed for ***",
    );
    assertEquals(thrown.code, "DeviceOperationError");
    assertSecretSafe(thrown, "/private/path");
  });
});

Deno.test("a missing scope is an auth error that names it", async () => {
  const error = {
    _tag: "EnvironmentAuthorizationError",
    message: "The authenticated token is missing required scope.",
    requiredScope: "terminal:operate",
  };
  await withServer(reply(failure({ _tag: "Fail", error })), async (client) => {
    await assertRejects(
      () => client.call("terminal.open", {}),
      T3AuthError,
      "terminal:operate",
    );
  });
});

Deno.test("a missing scope is named as the one to grant, not its older parent", async () => {
  const missing = {
    requiredScope: "orchestration:operate",
    requiredPermission: "settings:write",
  };
  const error = { _tag: "EnvironmentAuthorizationError", ...missing };
  await withServer(reply(failure({ _tag: "Fail", error })), async (client) => {
    await assertRejects(
      () => client.call("server.runStorageCleanup", {}),
      T3AuthError,
      "server.runStorageCleanup needs a token with settings:write.",
    );
  });
  const { requiredPermission: _narrow, ...older } = error;
  await withServer(
    reply(failure({ _tag: "Fail", error: older })),
    async (client) => {
      await assertRejects(
        () => client.call("server.runStorageCleanup", {}),
        T3AuthError,
        "orchestration:operate",
      );
    },
  );
});

Deno.test("defects and interruptions are reported without their content", async (t) => {
  const cases: [string, unknown, string][] = [
    ["die", failure({ _tag: "Die", defect: "/private/path" }), "defect"],
    ["defect", { _tag: "Defect", defect: "/private/path" }, "defect"],
    ["interrupt", failure({ _tag: "Interrupt" }), "interrupted"],
  ];
  for (const [name, message, code] of cases) {
    await t.step(name, () =>
      withServer(reply(message), async (client) => {
        const thrown = await assertRejects(
          () => client.call("server.demo", {}),
          T3ToolError,
        );
        assertEquals(thrown.code, code);
        assertSecretSafe(thrown, "/private/path");
      }));
  }
});

Deno.test("an unreadable exit fails", async () => {
  await withServer(
    reply({ _tag: "Exit", requestId: "1" }),
    async (client) => {
      await assertRejects(
        () => client.call("server.demo", {}),
        T3TransportError,
        "unreadable",
      );
    },
  );
});

Deno.test("a connection that drops after the request says so", async () => {
  await withServer(
    { message: (_message, socket) => socket.close() },
    async (client) => {
      await assertRejects(
        () => client.call("server.demo", {}),
        T3TransportError,
        "A change may still have been applied",
      );
    },
  );
});

Deno.test("an oversized reply is refused", async () => {
  await withServer(reply(success("é".repeat(600))), async (client, seen) => {
    await assertRejects(
      () => client.call("server.demo", {}),
      T3TransportError,
      "exceeded 1000 bytes",
    );
    await seen.closed;
  }, { maxResponseBytes: 1_000 });
});

Deno.test("a silent server times out and the socket closes", async () => {
  await withServer({}, async (client, seen) => {
    await assertRejects(
      () => client.call("server.demo", {}),
      T3TransportError,
      "timed out after 200 ms",
    );
    await seen.closed;
  }, { timeoutMs: 200 });
});

Deno.test("cancellation closes the socket", async () => {
  const controller = new AbortController();
  await withServer(
    { message: () => controller.abort(new Error("cancelled by user")) },
    async (client, seen) => {
      await assertRejects(
        () => client.call("server.demo", {}),
        Error,
        "cancelled by user",
      );
      await seen.closed;
    },
    { signal: controller.signal },
  );
});

Deno.test("a protocol mismatch says what to update", async () => {
  await withServer({
    http: (request) =>
      new URL(request.url).pathname === "/ws"
        ? Response.json({ code: "orchestration_protocol_incompatible" }, {
          status: 426,
        })
        : undefined,
  }, async (client, seen) => {
    const error = await assertRejects(
      () => client.call("server.demo", {}),
      T3TransportError,
      "does not support orchestration protocol 2",
    );
    assertEquals(error.status, 426);
    assertSecretSafe(error);
    const probe = seen.requests.at(-1)!;
    assertEquals(probe.url.search, "?orchestrationProtocol=2");
    assertEquals(probe.headers.get("authorization"), null);
  });
});

Deno.test("a refused upgrade does not show the ticket", async () => {
  await withServer({
    http: (request) =>
      new URL(request.url).pathname === "/ws"
        ? new Response(request.url, { status: 502 })
        : undefined,
  }, async (client) => {
    const error = await assertRejects(
      () => client.call("server.demo", {}),
      T3TransportError,
      "forwards WebSocket upgrades",
    );
    assertSecretSafe(error);
  });
});

Deno.test("a refused token names the reason without the body", async () => {
  await withServer({
    http: () =>
      Response.json({
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "session_expired",
        traceId: `trace ${TOKEN}`,
      }, { status: 401 }),
  }, async (client, seen) => {
    const error = await assertRejects(
      () => client.call("server.demo", {}),
      T3AuthError,
      "HTTP 401 (auth_invalid, session_expired)",
    );
    assertSecretSafe(error);
    assertEquals(seen.requests.length, 1);
  });
});

Deno.test("HTTP errors never repeat an unexpected body", async () => {
  await withServer({
    http: ({ headers }) =>
      Response.json({
        code: `leaked ${headers.get("authorization")}`,
        detail: "/private/path",
      }, { status: 500 }),
  }, async (client) => {
    const error = await assertRejects(
      () => client.httpJson("/api/voice/status"),
      T3TransportError,
      "HTTP 500.",
    );
    assertSecretSafe(error, "/private/path");
  });
});

Deno.test("redirects are refused, so the token stays put", async () => {
  await withServer(
    { http: () => Response.redirect("http://127.0.0.1:9/elsewhere", 307) },
    async (client) => {
      for (
        const run of [
          () => client.call("server.demo", {}),
          () => client.httpJson("/api/voice/status"),
        ]
      ) await assertRejects(run, T3TransportError, "HTTP 307");
    },
  );
});

Deno.test("a ticket reply without a ticket fails", async () => {
  await withServer({ http: () => Response.json({}) }, async (client) => {
    await assertRejects(
      () => client.call("server.demo", {}),
      T3TransportError,
      "no WebSocket ticket",
    );
  });
});

Deno.test("HTTP routes send bytes with the token", async () => {
  const bodies: Uint8Array[] = [];
  await withServer({
    http: async (request) => {
      bodies.push(await request.bytes());
      return Response.json({ text: "hi" });
    },
  }, async (client, seen) => {
    const body = Uint8Array.of(1, 2, 255);
    assertEquals(
      await client.httpJson("/api/voice/transcribe", { method: "POST", body }),
      { text: "hi" },
    );
    const [{ method, url, headers }] = seen.requests;
    assertEquals([method, url.pathname], ["POST", "/api/voice/transcribe"]);
    assertEquals(headers.get("content-type"), "application/octet-stream");
    assertEquals(headers.get("authorization"), `Bearer ${TOKEN}`);
    assertEquals(bodies, [body]);
  });
});

Deno.test("public HTTP routes do not get the token", async () => {
  await withServer({
    http: () => Response.json({ label: "Mac" }),
  }, async (client, seen) => {
    await client.httpJson("/.well-known/t3/environment", { authorize: false });
    assertEquals(seen.requests[0].headers.get("authorization"), null);
  });
});

Deno.test("HTTP replies must be JSON and within the limit", async () => {
  const bodies = ["<html>", JSON.stringify("x".repeat(2_000))];
  await withServer(
    { http: () => new Response(bodies.shift()) },
    async (client) => {
      for (const message of ["did not answer with JSON", "exceeded 1000"]) {
        await assertRejects(
          () => client.httpJson("/api/voice/status"),
          T3TransportError,
          message,
        );
      }
    },
    { maxResponseBytes: 1_000 },
  );
});

Deno.test("an unreachable server is named by origin only", async () => {
  const client = new RpcClient({
    url: "http://127.0.0.1:9/mcp",
    token: TOKEN,
    timeoutMs: 2_000,
    maxResponseBytes: 1_000,
    fetch: () => Promise.reject(new TypeError("refused")),
  });
  await assertRejects(
    () => client.call("server.demo", {}),
    T3TransportError,
    "Could not reach T3 Code at http://127.0.0.1:9.",
  );
});
