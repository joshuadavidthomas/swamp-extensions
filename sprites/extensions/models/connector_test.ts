// SPDX-License-Identifier: MIT

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { withMockedFetch } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { type JsonValue, testContext } from "./_lib/test_support.ts";
import { AccessPolicySchema } from "./_lib/connectors.ts";
import { model } from "./connector.ts";

const globalArgs = {
  name: "connection-slot",
  provider: "slack",
  token: "test-organization-token",
  baseUrl: "https://api.sprites.dev",
  timeoutMs: 30_000,
  maxResponseBytes: 1_000_000,
};

const policy = {
  allow_all: false,
  sprite_labels: ["production", "worker"],
  name_prefix: "jobs-",
  allowed_endpoints: ["/chat.postMessage", "/chat.*"],
  blocked_endpoints: ["/chat.delete"],
};

const connectionBase = {
  id: "connection-1",
  provider: "slack",
  provider_account_id: "team-1",
  provider_account_name: "Acme",
  scopes: "chat:write,channels:read" as string | null,
  connection_type: "oauth",
  access_policy: policy,
  provider_info: {
    icon: "speech-bubble",
    nested: { color: "aubergine", flags: [true, null, 3] },
  },
  user_id: "user-1" as string | null,
  token_expires_at: "2026-09-10T12:00:00Z",
  inserted_at: "2026-09-09T10:00:00Z",
  updated_at: "2026-09-09T11:00:00Z",
  usage_snippet: "fetch('/v1/gateway/slack/connection-1/...')",
};

function connection(overrides: Partial<typeof connectionBase> = {}) {
  return { ...connectionBase, ...overrides };
}

function jsonResponse(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
  });
}

Deno.test("access-policy method fields retain the published object description", () => {
  for (const name of ["createApiKey", "callback", "updatePolicy"] as const) {
    const field = model.methods[name].arguments.shape.access_policy;
    const schema = "unwrap" in field ? field.unwrap() : field;
    assertEquals(schema.description, AccessPolicySchema.description, name);
  }
});

Deno.test("method logs use the public description for start and finish", async () => {
  const context = testContext({ ...globalArgs, provider: "openrouter" });
  const logs: Array<[string, ...unknown[]]> = [];
  context.logger.info = (message, ...properties) => {
    logs.push([message, ...properties]);
  };
  await withMockedFetch(
    [jsonResponse({
      connection: connection({
        provider: "openrouter",
        connection_type: "provisioned",
        scopes: null,
        user_id: null,
      }),
    }, 201)],
    () => model.methods.provision.execute({}, context),
  );
  const operation = model.methods.provision.description;
  assertEquals(logs, [
    ["Starting {operation}", { operation }],
    ["Finished {operation}", { operation }],
  ]);
});

Deno.test("createApiKey sends snake_case credential and policy fields once", async () => {
  const context = testContext({ ...globalArgs, provider: "custom_api" });
  const { getWrittenResources } = context;
  let requestBody: unknown;

  const { calls } = await withMockedFetch(
    async (request) => {
      requestBody = await request.json();
      return jsonResponse({
        connection: connection({
          provider: "custom_api",
          connection_type: "api_key",
        }),
      }, 201);
    },
    () =>
      model.methods.createApiKey.execute(
        {
          api_key: "provider-secret",
          access_policy: policy,
        },
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(new URL(calls[0].url).pathname, "/v1/oauth/connections/api_key");
  assertEquals(requestBody, {
    provider: "custom_api",
    api_key: "provider-secret",
    access_policy: policy,
  });
  assertEquals(getWrittenResources().length, 1);
  assertEquals(getWrittenResources()[0].specName, "state");
});

Deno.test("provision sends only the provider and stores its connection", async () => {
  const context = testContext({ ...globalArgs, provider: "openrouter" });
  const { getWrittenResources } = context;
  let requestBody: unknown;

  const { calls } = await withMockedFetch(
    async (request) => {
      requestBody = await request.json();
      return jsonResponse({
        connection: connection({
          provider: "openrouter",
          connection_type: "provisioned",
          scopes: null,
          user_id: null,
        }),
      }, 201);
    },
    () =>
      model.methods.provision.execute(
        {},
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(
    new URL(calls[0].url).pathname,
    "/v1/oauth/connections/provision",
  );
  assertEquals(requestBody, { provider: "openrouter" });
  assertEquals(
    getWrittenResources()[0].data,
    connection({
      provider: "openrouter",
      connection_type: "provisioned",
      scopes: null,
      user_id: null,
    }),
  );
  assertEquals(getWrittenResources().length, 1);
});

Deno.test("get encodes the saved organization-scoped connector id", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection({ id: "connection/one" }) },
  });

  const { calls } = await withMockedFetch(
    [jsonResponse({ connection: connection({ id: "connection/one" }) })],
    () =>
      model.methods.get.execute(
        {},
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertStringIncludes(calls[0].url, "/v1/oauth/connections/connection%2Fone");
  assertEquals(
    context.getWrittenResources()[0].data,
    connection({ id: "connection/one" }),
  );
});

Deno.test("access policy input rejects unknown keys on every method that takes one", () => {
  const required = {
    createApiKey: { api_key: "key" },
    createCustomApi: {
      connector_name: "api",
      base_api_url: "https://api.example.com",
      access_token: "token",
    },
    callback: { code: "code" },
    updatePolicy: {},
  };
  for (
    const name of [
      "createApiKey",
      "createCustomApi",
      "callback",
      "updatePolicy",
    ] as const
  ) {
    const parse = (access_policy: JsonValue) =>
      model.methods[name].arguments.safeParse({
        ...required[name],
        access_policy,
      }).success;
    assertEquals(parse(policy), true, name);
    assertEquals(
      parse({ allow_all: true, blocked_endpoint: ["/admin.*"] }),
      false,
      name,
    );
  }
});

Deno.test("connection reads keep access policy fields this extension does not know", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });
  const reported = { ...policy, allowed_methods: ["GET"] };
  await withMockedFetch(
    [jsonResponse({ connection: connection({ access_policy: reported }) })],
    () => model.methods.get.execute({}, context),
  );
  assertEquals(
    context.getWrittenResources()[0].data,
    connection({ access_policy: reported }),
  );
});

Deno.test("updatePolicy sends the complete replacement policy", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });
  let requestBody: unknown;

  const { calls } = await withMockedFetch(
    async (request) => {
      requestBody = await request.json();
      return jsonResponse({ connection: connection() });
    },
    () =>
      model.methods.updatePolicy.execute(
        { access_policy: policy },
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "PUT");
  assertEquals(
    new URL(calls[0].url).pathname,
    "/v1/oauth/connections/connection-1",
  );
  assertEquals(requestBody, { access_policy: policy });
  assertEquals(context.getWrittenResources().length, 1);
});

Deno.test("delete sends one DELETE and clears the saved id", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });

  const { result, calls } = await withMockedFetch(
    [new Response(null, { status: 204 })],
    () =>
      model.methods.delete.execute(
        {},
        context,
      ),
  );

  assertEquals(calls.map((call) => call.method), ["DELETE"]);
  assertEquals(result.dataHandles.length, 0);
  const writes = context.getWrittenResources();
  assertEquals(writes.length, 0);
  assertEquals(context.getDeletedResources(), ["state"]);
});

Deno.test("delete accepts a 404 as an already-completed deletion", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });

  const { calls } = await withMockedFetch(
    [jsonResponse({ error: "not found" }, 404)],
    () =>
      model.methods.delete.execute(
        {},
        context,
      ),
  );

  assertEquals(calls.map((call) => call.method), ["DELETE"]);
  assertEquals(context.getWrittenResources(), []);
  assertEquals(context.getDeletedResources(), ["state"]);
});

Deno.test("authorize sends OAuth query fields and stores sensitive output", async () => {
  const context = testContext({ ...globalArgs, provider: "github" });

  const { calls } = await withMockedFetch(
    [jsonResponse({
      authorize_url:
        "https://github.com/login/oauth/authorize?client_id=client",
      state: "server-state",
    })],
    () =>
      model.methods.authorize.execute(
        {
          scopes: "repo,user",
          add_scopes: "workflow",
          redirect_uri: "https://client.example.test/oauth/callback",
          state: "client-state",
        },
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  const url = new URL(calls[0].url);
  assertEquals(url.pathname, "/v1/oauth/github/authorize");
  assertEquals(url.searchParams.get("scopes"), "repo,user");
  assertEquals(url.searchParams.get("add_scopes"), "workflow");
  assertEquals(
    url.searchParams.get("redirect_uri"),
    "https://client.example.test/oauth/callback",
  );
  assertEquals(url.searchParams.get("state"), "client-state");
  assertEquals(context.getWrittenResources()[0].specName, "authorize");
});

Deno.test("callback sends code and saved state and policy without the provider path field", async () => {
  const context = testContext({ ...globalArgs, provider: "github" }, {
    storedResources: {
      authorize: {
        authorize_url: "https://example.com/authorize",
        state: "server-state",
      },
    },
  });
  let requestBody: unknown;

  const { calls } = await withMockedFetch(
    async (request) => {
      requestBody = await request.json();
      return jsonResponse(
        { connection: connection({ provider: "github" }) },
        201,
      );
    },
    () =>
      model.methods.callback.execute(
        {
          code: "oauth-code",
          redirect_uri: "https://client.example.test/oauth/callback",
          access_policy: policy,
        },
        context,
      ),
  );

  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(new URL(calls[0].url).pathname, "/v1/oauth/github/callback");
  assertEquals(requestBody, {
    code: "oauth-code",
    redirect_uri: "https://client.example.test/oauth/callback",
    state: "server-state",
    access_policy: policy,
  });
  assertEquals(context.getWrittenResources()[0].specName, "state");
});

Deno.test("connector binding methods refuse an already saved connection id", async () => {
  const required = {
    createApiKey: { api_key: "secret" },
    createCustomApi: {
      connector_name: "crm",
      base_api_url: "https://crm.example.com",
      access_token: "secret",
    },
    provision: {},
    authorize: {},
    callback: { code: "secret" },
  };
  for (
    const name of [
      "createApiKey",
      "createCustomApi",
      "provision",
      "authorize",
      "callback",
    ] as const
  ) {
    const context = testContext(globalArgs, {
      storedResources: {
        state: connection(),
        authorize: { authorize_url: "https://example.com", state: "s" },
      },
    });
    const { calls } = await withMockedFetch([], () =>
      assertRejects(
        () =>
          model.methods[name].execute(
            model.methods[name].arguments.parse(required[name]) as never,
            context,
          ),
        Error,
        "already saved",
      ));
    assertEquals(calls.length, 0);
    assertEquals(context.getWrittenResources(), []);
    assertEquals(context.getDeletedResources(), []);
  }
});
Deno.test("connector non-binding methods require the saved connection identity", async () => {
  for (
    const name of [
      "get",
      "updatePolicy",
      "updateCustomApi",
      "getBalance",
      "getUsage",
      "delete",
    ] as const
  ) {
    const context = testContext(globalArgs);
    const methodArgs = () => {
      if (name === "updatePolicy") return { access_policy: policy };
      if (name === "updateCustomApi") return { connector_name: "crm" };
      return {};
    };
    const { calls } = await withMockedFetch([], () =>
      assertRejects(
        () =>
          model.methods[name].execute(
            model.methods[name].arguments.parse(methodArgs()) as never,
            context,
          ),
        Error,
        "No connection identity is saved",
      ));
    assertEquals(calls.length, 0);
    assertEquals(context.getWrittenResources(), []);
  }
});
Deno.test("connector lookup binds a connection with secrets excluded", async () => {
  const context = testContext(globalArgs);
  const { calls } = await withMockedFetch([
    jsonResponse({
      connection: {
        ...connection({ id: "connection/one" }),
        api_key: "secret",
        access_token: "secret",
        refresh_token: "secret",
      },
    }),
  ], () => model.methods.lookup.execute({ id: "connection/one" }, context));
  assertEquals(
    calls[0].url,
    "https://api.sprites.dev/v1/oauth/connections/connection%2Fone",
  );
  assertEquals(
    context.getWrittenResources()[0].data,
    connection({ id: "connection/one" }),
  );
});
Deno.test("connector callback requires pending authorization and clears it only on success", async () => {
  const context = testContext(globalArgs);
  await withMockedFetch(
    [],
    () =>
      assertRejects(
        () => model.methods.callback.execute({ code: "secret" }, context),
        Error,
        "No pending OAuth",
      ),
  );
  for (const success of [false, true]) {
    const pending = {
      authorize_url: "https://example.com/authorize",
      state: "saved-secret",
    };
    const test = testContext(globalArgs, {
      storedResources: { authorize: pending },
    });
    let body: unknown;
    await withMockedFetch(
      async (req) => {
        body = await req.json();
        return success
          ? jsonResponse({ connection: connection() })
          : jsonResponse({ error: "failed" }, 500);
      },
      (): Promise<unknown> =>
        success
          ? model.methods.callback.execute({ code: "code" }, test)
          : assertRejects(
            () => model.methods.callback.execute({ code: "code" }, test),
            Error,
          ),
    );
    assertEquals(body, { code: "code", state: "saved-secret" });
    assertEquals(test.getDeletedResources(), success ? ["authorize"] : []);
    assertEquals(test.getWrittenResources().length, success ? 1 : 0);
  }
  assertEquals(model.resources.authorize.schema.meta()?.sensitive, true);
});

const customApiFields = {
  base_api_url: "https://crm.example.com/api",
  access_token: "provider-secret",
  refresh_token: "refresh-secret",
  auth_method: "custom_header",
  auth_custom_header_name: "X-Crm-Key",
  test_url: "https://crm.example.com/api/me",
  access_policy: policy,
} as const;
const customApi = { connector_name: "crm", ...customApiFields };

Deno.test("createCustomApi sends every field once and stores no credential", async () => {
  const context = testContext({ ...globalArgs, provider: "custom_api" });
  const saved = connection({ provider: "custom_api" });
  const { calls } = await withMockedFetch(
    [jsonResponse({ connection: saved }, 201)],
    () => model.methods.createCustomApi.execute(customApi, context),
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(
    new URL(calls[0].url).pathname,
    "/v1/oauth/connections/custom_api",
  );
  assertEquals(JSON.parse(calls[0].body ?? "null"), {
    name: "crm",
    ...customApiFields,
  });
  assertEquals(context.getWrittenResources()[0].data, saved);
});

Deno.test("createCustomApi refuses an instance configured for another provider", async () => {
  const context = testContext(globalArgs);
  const { calls } = await withMockedFetch([], () =>
    assertRejects(
      () => model.methods.createCustomApi.execute(customApi, context),
      Error,
      "provider is custom_api",
    ));
  assertEquals(calls.length, 0);
});

Deno.test("updateCustomApi sends only the given fields to the saved connection", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection({ id: "connection/one" }) },
  });
  const { calls } = await withMockedFetch(
    [jsonResponse({ connection: connection({ id: "connection/one" }) })],
    () =>
      model.methods.updateCustomApi.execute(
        { auth_header_prefix: "" },
        context,
      ),
  );
  assertEquals(calls[0].method, "PUT");
  assertEquals(
    calls[0].url,
    "https://api.sprites.dev/v1/oauth/connections/custom_api/connection%2Fone",
  );
  assertEquals(JSON.parse(calls[0].body ?? "null"), { auth_header_prefix: "" });
  assertEquals(context.getWrittenResources()[0].specName, "state");

  // Swamp merges the global arguments in, including this instance's own name.
  const parse = (args: Record<string, string>) =>
    model.methods.updateCustomApi.arguments.safeParse({
      ...globalArgs,
      ...args,
    });
  assertEquals(parse({}).success, false);
  assertEquals(parse({ refresh_token: "r" }).success, false);
  const both = { refresh_token: "r", access_token: "a" };
  assertEquals(parse(both).data, both);
});

Deno.test("updateCustomApi renames the connector only when connector_name is given", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });
  const { calls } = await withMockedFetch(
    [jsonResponse({ connection: connection() })],
    () =>
      model.methods.updateCustomApi.execute({ connector_name: "crm" }, context),
  );
  assertEquals(JSON.parse(calls[0].body ?? "null"), { name: "crm" });
});

Deno.test("testCustomApi uses the saved connection and records a rejected credential", async () => {
  const context = testContext(globalArgs, {
    storedResources: { state: connection() },
  });
  const outcome = { status: "error", message: "HTTP 401", latency_ms: null };
  const { calls } = await withMockedFetch(
    [jsonResponse({ result: outcome })],
    () => model.methods.testCustomApi.execute({}, context),
  );
  assertEquals(calls[0].method, "POST");
  assertEquals(
    new URL(calls[0].url).pathname,
    "/v1/oauth/connections/custom_api/test",
  );
  assertEquals(JSON.parse(calls[0].body ?? "null"), {
    connection_id: "connection-1",
  });
  assertEquals(context.getWrittenResources()[0].specName, "testCustomApi");
  assertEquals(context.getWrittenResources()[0].data, outcome);
});

Deno.test("testCustomApi without a saved connection needs a credential and URL", async () => {
  const settings = {
    access_token: "provider-secret",
    test_url: "https://crm.example.com/me",
  };
  const { calls } = await withMockedFetch(
    [jsonResponse({ result: { status: "ok", message: "HTTP 200" } })],
    async () => {
      await assertRejects(
        () =>
          model.methods.testCustomApi.execute(
            { test_url: settings.test_url },
            testContext(globalArgs),
          ),
        Error,
        "Provide access_token and test_url",
      );
      await model.methods.testCustomApi.execute(
        settings,
        testContext(globalArgs),
      );
    },
  );
  assertEquals(calls.length, 1);
  assertEquals(JSON.parse(calls[0].body ?? "null"), settings);
});

Deno.test("getBalance and getUsage read and unwrap the saved connection's reports", async () => {
  const reports = {
    getBalance: {
      key: "balance",
      data: {
        usage_usd: 1.25,
        limit_usd: null,
        remaining_usd: null,
        disabled: false,
        key_hash: "hash-1",
      },
    },
    getUsage: {
      key: "usage",
      data: {
        daily_usd: null,
        weekly_usd: 2,
        monthly_usd: 3,
        daily_series: [],
        weekly_series: [{ ts: 1_790_000_000, usd: 2 }],
        monthly_series: [],
        model_breakdown: [{ model: "openai/gpt", usd: 3 }],
      },
    },
  };
  for (const name of ["getBalance", "getUsage"] as const) {
    const { key, data } = reports[name];
    const context = testContext(globalArgs, {
      storedResources: { state: connection() },
    });
    const { calls } = await withMockedFetch(
      [jsonResponse({ [key]: data })],
      () => model.methods[name].execute({}, context),
    );
    assertEquals(
      calls[0].url,
      `https://api.sprites.dev/v1/oauth/connections/connection-1/${key}`,
    );
    assertEquals(context.getWrittenResources()[0].specName, name);
    assertEquals(context.getWrittenResources()[0].data, data);
  }
});

Deno.test("callback accepts a credential or payload in place of a code", async () => {
  const schema = model.methods.callback.arguments;
  assertEquals(schema.safeParse({ user_id: "user-1" }).success, false);
  for (const args of [{ credential: "secret" }, { payload: "secret" }]) {
    const context = testContext(globalArgs, {
      storedResources: {
        authorize: {
          authorize_url: "https://example.com/authorize",
          state: "server-state",
          expires_at: "2026-09-10T12:00:00Z",
        },
      },
    });
    const { calls } = await withMockedFetch(
      [jsonResponse({ connection: connection() }, 201)],
      () => model.methods.callback.execute(schema.parse(args), context),
    );
    assertEquals(JSON.parse(calls[0].body ?? "null"), {
      ...args,
      state: "server-state",
    });
  }
});

Deno.test("connector credential arguments are marked sensitive", () => {
  const { createApiKey, createCustomApi, updateCustomApi, testCustomApi } =
    model.methods;
  const { callback } = model.methods;
  for (
    const field of [
      createApiKey.arguments.shape.api_key,
      createCustomApi.arguments.shape.access_token,
      createCustomApi.arguments.shape.refresh_token,
      updateCustomApi.arguments.shape.access_token,
      updateCustomApi.arguments.shape.refresh_token,
      testCustomApi.arguments.shape.access_token,
      callback.arguments.shape.code,
      callback.arguments.shape.credential,
      callback.arguments.shape.payload,
    ]
  ) {
    assertEquals(field.meta()?.sensitive, true);
  }
});
