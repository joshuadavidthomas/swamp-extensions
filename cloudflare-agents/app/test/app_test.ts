// SPDX-License-Identifier: MIT
import {
  abortAllDurableObjects,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../src/index.ts";
import type { SubmitRequest } from "../src/protocol.ts";
import { ai, says } from "./worker.ts";

const TOKEN = "test-token-0123456789";
const AGENT = "/v1/agents/pi-agent";
const OTHER_MODEL = "@cf/zai-org/glm-4.7-flash";
const MODEL = env.PI_MODEL;

interface Call {
  token?: string | null;
  headers?: Record<string, string>;
  body?: string;
  method?: string;
  env?: Partial<Env>;
}

async function call(path: string, options: Call = {}) {
  const { token = TOKEN, body, method = body ? "POST" : "GET" } = options;
  const headers = new Headers(options.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  const request = new Request<unknown, IncomingRequestCfProperties>(
    `https://app.example${path}`,
    { method, headers, body },
  );
  const response = await app.fetch(request, { ...env, ...options.env });
  // deno-lint-ignore no-explicit-any
  return { status: response.status, body: await response.json<any>() };
}

let count = 0;
/** A session no other test uses. */
function session() {
  const id = `s${++count}`;
  const base = `${AGENT}/${id}`;
  return {
    id,
    submit: (body: Partial<SubmitRequest>) =>
      call(`${base}/operations`, {
        body: JSON.stringify({ operationId: "op", ...body }),
      }),
    read: (waitMs = 10_000, operationId = "op") =>
      call(`${base}/operations/${operationId}?waitMs=${waitMs}`),
    transcript: async () => (await call(`${base}/transcript`)).body.messages,
  };
}

/** A model that answers only after `open()`. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  ai.answer = async () => {
    await promise;
    return says("late")();
  };
  return { open: resolve };
}

const codeOf = ({ status, body }: Awaited<ReturnType<typeof call>>) => [
  status,
  body.error?.code,
];

beforeEach(() => ai.reset());

describe("authentication", () => {
  const upgrade = { Upgrade: "websocket", Connection: "Upgrade" };
  const routes: [string, string, Call][] = [
    ["info", "/v1/info", {}],
    ["read", `${AGENT}/auth/operations/op`, {}],
    ["submit", `${AGENT}/auth/operations`, { body: "{}" }],
    ["transcript", `${AGENT}/auth/transcript`, {}],
    ["WebSocket", `${AGENT}/auth`, { headers: upgrade }],
    ["encoded WebSocket", `/v1/agents/pi%2Dagent/auth`, { headers: upgrade }],
    ["unknown", "/nowhere", {}],
  ];
  it.each(routes)("guards the %s route", async (_name, path, options) => {
    for (const token of [null, "wrong", `${TOKEN}x`, ""]) {
      expect(codeOf(await call(path, { ...options, token })))
        .toEqual([401, "unauthorized"]);
    }
    for (const AGENT_TOKEN of [undefined, "", "short"]) {
      const closed = { AGENT_TOKEN } as Partial<Env>;
      expect(
        codeOf(
          await call(path, {
            ...options,
            env: closed,
            token: AGENT_TOKEN || null,
          }),
        ),
      ).toEqual([500, "token_not_configured"]);
    }
  });

  it("refuses WebSockets even with the token", async () => {
    expect(codeOf(await call(`${AGENT}/ws`, { headers: upgrade })))
      .toEqual([400, "websocket_not_supported"]);
  });
});

describe("routes", () => {
  it("describes the app", async () => {
    expect((await call("/v1/info")).body).toEqual({
      protocol: 1,
      app: "@josh/cloudflare-agents",
      providers: { pi: { defaultModel: MODEL } },
    });
  });

  it.each([
    ["/", "GET"],
    ["/v1/agents/claude-agent/s/operations", "POST"],
    [`${AGENT}/s`, "GET"],
    [`${AGENT}/s/operations`, "GET"],
    [`${AGENT}/s/operations/op/more`, "GET"],
    [`${AGENT}/s/operations/op`, "DELETE"],
  ])("answers 404 for %s %s", async (path, method) => {
    expect(codeOf(await call(path, { method })))
      .toEqual([404, "route_not_found"]);
  });

  it.each([
    ["not JSON", "{"],
    ["no prompt", '{"operationId":"op"}'],
    ["an empty prompt", '{"operationId":"op","prompt":""}'],
    ["a bad id", '{"operationId":"a/b","prompt":"x"}'],
    ["an unknown field", '{"operationId":"op","prompt":"x","extra":1}'],
  ])("refuses a body with %s", async (_name, body) => {
    expect(codeOf(await call(`${AGENT}/bad/operations`, { body })))
      .toEqual([400, "invalid_request"]);
  });

  it("refuses a wait that is too long, and a bad session name", async () => {
    expect(codeOf(await session().read(25_001)))
      .toEqual([400, "invalid_request"]);
    expect(codeOf(await call(`${AGENT}/a%20b/transcript`)))
      .toEqual([400, "invalid_request"]);
  });

  it("refuses a body over the size limit", async () => {
    const { submit } = session();
    expect(codeOf(await submit({ prompt: "x".repeat(1_048_576) })))
      .toEqual([413, "request_too_large"]);
  });
});

describe("operations", () => {
  it("returns the receipt first, then the answer with its usage", async () => {
    const { id, submit, read, transcript } = session();
    const model = gate();
    const { status, body } = await submit({ prompt: "2+2?" });
    expect([status, body.receipt]).toEqual([
      202,
      { operationId: "op", session: id, accepted: true },
    ]);
    expect((await read(0)).body.operation.status).toMatch(/queued|running/);
    model.open();

    expect((await read()).body.operation).toEqual({
      operationId: "op",
      session: id,
      status: "done",
      text: "late",
      model: MODEL,
      usage: expect.objectContaining({
        inputTokens: 12,
        outputTokens: 3,
        numTurns: 1,
      }),
    });
    expect(await transcript()).toMatchObject([
      { role: "user", text: "2+2?", operationId: "op" },
      { role: "assistant", text: "late", stopReason: "stop" },
    ]);
  });

  it("tells an unknown operation from a finished one", async () => {
    const { submit, read } = session();
    expect(codeOf(await read())).toEqual([404, "operation_not_found"]);
    await submit({ prompt: "x" });
    expect((await read()).body.operation.status).toBe("done");
    expect(codeOf(await read(0, "other")))
      .toEqual([404, "operation_not_found"]);
  });

  it("does not know an operation that a crash kept from the harness", async () => {
    const { id, submit, read } = session();
    const stub = env.PiAgent.get(env.PiAgent.idFromName(id));
    await runInDurableObject(stub, (_agent, { storage }) => {
      storage.kv.put("operation:op", "");
    });
    expect(codeOf(await read())).toEqual([404, "operation_not_found"]);
    await runInDurableObject(stub, (_agent, { storage }) => {
      storage.kv.delete("operation:op");
    });
    await submit({ prompt: "x" });
    expect((await read()).body.operation.status).toBe("done");
  });

  it("ends a bounded wait while the model still runs", async () => {
    const { submit, read } = session();
    const model = gate();
    await submit({ prompt: "x" });
    const started = Date.now();
    expect((await read(300)).body.operation.status).toBe("running");
    expect(Date.now() - started).toBeLessThan(2_000);
    model.open();
    expect((await read()).body.operation.status).toBe("done");
  });

  it("queues a second prompt and keeps each one's own answer", async () => {
    const { submit, read } = session();
    const model = gate();
    await submit({ prompt: "one" });
    await submit({ prompt: "two", operationId: "op2" });
    expect((await read(0, "op2")).body.operation.status).toBe("queued");
    model.open();
    expect((await read()).body.operation.usage.numTurns).toBe(1);
    expect((await read(10_000, "op2")).body.operation.usage.numTurns).toBe(1);
  });

  it("runs a prompt once however often it is sent", async () => {
    const { submit, read, transcript } = session();
    const sent = await Promise.all(
      [1, 2, 3].map(() => submit({ prompt: "x" })),
    );
    expect(sent.filter(({ body }) => body.receipt.accepted)).toHaveLength(1);
    await read();
    expect((await submit({ prompt: "x" })).status).toBe(200);
    expect(ai.models).toHaveLength(1);
    expect(await transcript()).toHaveLength(2);
  });

  it("refuses an id that was used for another prompt", async () => {
    const { submit } = session();
    await submit({ prompt: "x" });
    expect(codeOf(await submit({ prompt: "y" })))
      .toEqual([409, "operation_conflict"]);
  });

  it("finishes after the object is torn down in the middle of a run", async () => {
    const { submit, read, transcript } = session();
    gate();
    await submit({ prompt: "x" });
    expect((await read(200)).body.operation.status).toBe("running");
    ai.answer = says("again");
    await abortAllDurableObjects();
    expect((await read()).body.operation)
      .toMatchObject({ status: "done", text: "again" });
    const answers = (await transcript())
      .filter(({ role, text }: { role: string; text: string }) =>
        role === "assistant" && text
      );
    expect(answers).toHaveLength(1);
  });
});

describe("failures", () => {
  it("reports a rate limit with the provider's error", async () => {
    const { submit, read } = session();
    ai.answer = () =>
      Response.json(
        { errors: [{ code: 4006, message: "Daily limit reached" }] },
        { status: 429 },
      );
    await submit({ prompt: "x" });
    expect((await read(20_000)).body.operation).toMatchObject({
      status: "unanswered",
      reason: "model_error",
      error: expect.stringContaining("Daily limit reached"),
      capacityStop: true,
    });
  }, 30_000);

  it("settles a prompt queued behind a failed one", async () => {
    const { submit, read } = session();
    const { promise, resolve } = Promise.withResolvers<void>();
    ai.answer = async () => {
      await promise;
      return Response.json({ errors: [{ message: "no" }] }, { status: 400 });
    };
    await submit({ prompt: "one" });
    await submit({ prompt: "two", operationId: "op2" });
    resolve();
    expect((await read()).body.operation.status).toBe("unanswered");
    expect((await read(10_000, "op2")).body.operation)
      .toMatchObject({ status: "unanswered", reason: expect.any(String) });
  });

  it("marks an answer cut off by the output limit", async () => {
    const { submit, read } = session();
    ai.answer = says("half an", "length");
    await submit({ prompt: "x" });
    expect((await read()).body.operation).toMatchObject({ truncated: true });
  });
});

describe("models", () => {
  it("uses the model given when the session is created", async () => {
    const { submit, read } = session();
    expect((await submit({ prompt: "x", model: OTHER_MODEL })).status)
      .toBe(202);
    expect((await read()).body.operation.model).toBe(OTHER_MODEL);
    expect(ai.models).toEqual([OTHER_MODEL]);
    expect(
      codeOf(await submit({ prompt: "y", model: MODEL, operationId: "op2" })),
    ).toEqual([409, "session_model_fixed"]);
  });

  it("lets a session that was only read choose its model", async () => {
    const { submit, read, transcript } = session();
    expect(codeOf(await read(0))).toEqual([404, "operation_not_found"]);
    expect(await transcript()).toEqual([]);
    expect((await submit({ prompt: "x", model: OTHER_MODEL })).status)
      .toBe(202);
    expect((await read()).body.operation.model).toBe(OTHER_MODEL);
  });

  it("refuses an unknown model and leaves the id free", async () => {
    const { submit } = session();
    expect(codeOf(await submit({ prompt: "x", model: "@cf/no/such" })))
      .toEqual([400, "unknown_model"]);
    expect((await submit({ prompt: "x" })).status).toBe(202);
  });
});
