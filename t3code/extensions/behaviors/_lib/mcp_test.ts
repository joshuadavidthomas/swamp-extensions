// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3AuthError, T3ToolError, T3TransportError } from "./errors.ts";
import { McpClient, type McpOptions, postToServer, readEvents } from "./mcp.ts";
import type { JsonValue } from "./schemas.ts";

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  // deno-lint-ignore no-explicit-any
  body: any;
}
type Reply = (seen: Seen) => Response | Promise<Response>;

const json = (body: JsonValue, init?: ResponseInit) =>
  Response.json(body, init);
const result = (
  id: string | number | null,
  structuredContent: JsonValue,
) => ({
  jsonrpc: "2.0",
  id,
  result: { content: [], structuredContent },
});

function handshake(seen: Seen, session: string): Response | undefined {
  if (seen.method === "DELETE") return new Response(null, { status: 204 });
  if (seen.body?.method === "initialize") {
    return json({
      jsonrpc: "2.0",
      id: seen.body.id,
      result: { protocolVersion: "2025-06-18", capabilities: {} },
    }, { headers: { "mcp-session-id": session } });
  }
  if (seen.body?.method !== "tools/call" && seen.path === "/mcp") {
    return new Response(null, { status: 202 });
  }
}

/** Serve a mock MCP endpoint on loopback for one test. */
async function withServer(
  onTool: Reply,
  test: (client: McpClient, seen: Seen[], options: McpOptions) => Promise<void>,
  overrides: Partial<McpOptions> = {},
): Promise<void> {
  const seen: Seen[] = [];
  let sessions = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const text = await request.text();
      const entry = {
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: text.startsWith("{") ? JSON.parse(text) : text,
      };
      seen.push(entry);
      if (entry.body?.method === "initialize") sessions++;
      return handshake(entry, `session-${sessions}`) ?? await onTool(entry);
    },
  );
  const options = {
    url: `http://127.0.0.1:${server.addr.port}/mcp`,
    token: "test-token",
    timeoutMs: 2_000,
    maxResponseBytes: 10_000,
    ...overrides,
  };
  const client = new McpClient(options);
  try {
    await test(client, seen, options);
  } finally {
    await client.close();
    await server.shutdown();
  }
}

Deno.test("JSON reply after the handshake, with session and auth headers", async () => {
  await withServer(
    ({ body }) => json(result(body.id, { ok: body.params.arguments.n })),
    async (client, seen) => {
      assertEquals(await client.callTool("t3_demo", { n: 1 }), { ok: 1 });
      assertEquals(await client.callTool("t3_demo", { n: 2 }), { ok: 2 });
      await client.close();

      assertEquals(
        seen.map(({ method, body }) => body?.method ?? method),
        [
          "initialize",
          "notifications/initialized",
          "tools/call",
          "tools/call",
          "DELETE",
        ],
      );
      for (const { headers } of seen) {
        assertEquals(headers.get("authorization"), "Bearer test-token");
        assertEquals(headers.get("t3-mode-limit"), "auto/default");
      }
      assertEquals(
        seen.map(({ headers }) => headers.get("mcp-session-id")),
        [null, "session-1", "session-1", "session-1", "session-1"],
      );
    },
    { modeLimit: "auto/default" },
  );
});

Deno.test("event stream reply ends the call while the stream stays open", async () => {
  await withServer(({ body }) => {
    const events = [
      { jsonrpc: "2.0", method: "notifications/progress", params: {} },
      { jsonrpc: "2.0", id: "server-1", method: "ping" },
      result(body.id, { streamed: true }),
    ].map((event) =>
      `event: message\r\ndata: ${JSON.stringify(event)}\r\n\r\n`
    );
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) =>
        events.forEach((event) =>
          controller.enqueue(new TextEncoder().encode(event))
        ),
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  }, async (client, seen) => {
    assertEquals(await client.callTool("t3_demo", {}), { streamed: true });
    const pong = seen.find(({ body }) => body?.id === "server-1");
    assertEquals(pong?.body.result, {});
  });
});

Deno.test("events split anywhere are reassembled", async () => {
  const bytes = new TextEncoder().encode(
    ': note\r\n\r\ndata: {"a":\r\ndata: "é"}\r\n\r\ndata: last',
  );
  const stream = ReadableStream.from([...bytes].map((b) => Uint8Array.of(b)));
  assertEquals(await Array.fromAsync(readEvents(stream)), [
    '{"a":\n"é"}',
    "last",
  ]);
});

Deno.test("tool failures keep T3 Code's code and message", async () => {
  const failure = { code: "thread_not_found", message: "No such thread." };
  await withServer(({ body }) =>
    json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(failure) }],
      },
    }), async (client) => {
    const error = await assertRejects(
      () => client.callTool("t3_thread_read", {}),
      T3ToolError,
      "No such thread.",
    );
    assertEquals(error.code, "thread_not_found");
  });
});

Deno.test("protocol errors are tool errors", async () => {
  await withServer(({ body }) =>
    json({
      jsonrpc: "2.0",
      id: body.id,
      error: { code: -32602, message: "Tool 'nope' not found" },
    }), async (client) => {
    await assertRejects(
      () => client.callTool("nope", {}),
      T3ToolError,
      "(-32602): Tool 'nope' not found",
    );
  });
});

Deno.test("a refused token is an auth error that does not repeat it", async () => {
  await withServer(
    ({ headers }) =>
      new Response(
        `unauthorized for ${
          headers.get("authorization")
        } on /api/hooks/id/secret`,
        { status: 401 },
      ),
    async (client) => {
      const error = await assertRejects(
        () => client.callTool("t3_demo", {}),
        T3AuthError,
        "HTTP 401",
      );
      assertEquals(error.message.includes("test-token"), false);
      assertEquals(error.message.includes("Bearer"), false);
      assertEquals(error.message.includes("/api/hooks/id/secret"), false);
    },
  );
});

Deno.test("an expired session is reopened once", async () => {
  await withServer(
    ({ body, headers }) =>
      headers.get("mcp-session-id") === "session-1"
        ? new Response(null, { status: 404 })
        : json(result(body.id, { ok: true })),
    async (client, seen) => {
      assertEquals(await client.callTool("t3_demo", {}), { ok: true });
      const opened = seen.filter(({ body }) => body?.method === "initialize");
      assertEquals(opened.length, 2);
    },
  );
});

Deno.test("a server error is not retried", async () => {
  await withServer(
    () => new Response("down", { status: 503 }),
    async (client, seen) => {
      const error = await assertRejects(
        () => client.callTool("t3_thread_launch", {}),
        T3TransportError,
      );
      assertEquals(error.status, 503);
      const calls = seen.filter(({ body }) => body?.method === "tools/call");
      assertEquals(calls.length, 1);
    },
  );
});

Deno.test("redirects are refused, so the token stays put", async () => {
  await withServer(
    ({ path }) => Response.redirect(`http://127.0.0.1:9${path}`, 307),
    async (client) => {
      await assertRejects(
        () => client.callTool("t3_demo", {}),
        T3TransportError,
        "HTTP 307",
      );
    },
  );
});

Deno.test("a silent server times out", async () => {
  const { promise, resolve } = Promise.withResolvers<Response>();
  await withServer(() => promise, async (client) => {
    await assertRejects(
      () => client.callTool("t3_demo", {}),
      T3TransportError,
      "timed out after 150 ms",
    );
    resolve(new Response(null));
  }, { timeoutMs: 150 });
});

Deno.test("oversized JSON and event replies are refused", async (t) => {
  for (const type of ["application/json", "text/event-stream"]) {
    await t.step(type, () =>
      withServer(
        () =>
          new Response(`data: ${"x".repeat(5_000)}`, {
            headers: { "content-type": type },
          }),
        async (client) => {
          await assertRejects(
            () => client.callTool("t3_demo", {}),
            T3TransportError,
            "exceeded 1000 bytes",
          );
        },
        { maxResponseBytes: 1_000 },
      ));
  }
});

Deno.test("cancellation stops a call", async () => {
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers<Response>();
  await withServer(() => {
    controller.abort(new Error("cancelled by user"));
    return promise;
  }, async (client) => {
    await assertRejects(
      () => client.callTool("t3_demo", {}),
      Error,
      "cancelled by user",
    );
    resolve(new Response(null));
  }, { signal: controller.signal });
});

Deno.test("uploads go to the same server without the token", async () => {
  await withServer(
    () => new Response("stored"),
    async (_client, seen, options) => {
      const reply = await postToServer(options, "/api/attachments/upload/abc", {
        body: "bytes",
        headers: { "content-type": "text/plain" },
      });
      assertEquals(reply, "stored");
      assertEquals(seen[0].path, "/api/attachments/upload/abc");
      assertEquals(seen[0].headers.get("authorization"), null);
      assertEquals(seen[0].body, "bytes");
    },
  );
});
