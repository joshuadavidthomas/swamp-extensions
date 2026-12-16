// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./environment.ts";

const { methods, resources } = behavior;
const preferences = {
  defaultThreadEnvMode: "worktree",
  newWorktreesStartFromOrigin: true,
  enableProviderUpdateChecks: true,
  backgroundActivity: { profile: "balanced" },
  sourceControlWritingStyle: {
    mode: "custom",
    followChangeRequestTemplates: true,
    customInstructions: "Be brief.",
    truncated: false,
  },
};
const machine = {
  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
  cpuCount: 8,
  cpuUsedPercent: null,
  memoryAvailableGb: 10,
  memoryTotalGb: 32,
  diskFreeGb: 100,
};
const link = {
  environmentId: "env-2",
  label: "Big Box",
  status: "reachable",
  access: "auto",
  expiresAt: "2027-01-01T00:00:00Z",
  lastError: null,
};
const theme = {
  current: "",
  sidebarRowLayout: { compact: ["title"] },
  builtIn: ["t3"],
  published: [],
  themesDir: "/data/themes",
  guide: "Roles.",
};

Deno.test("results are stored under the fields they declare", async (t) => {
  const identity = {
    environmentId: "env-1",
    label: "Mac",
    serverVersion: "0.1.17",
    platform: { os: "darwin", arch: "arm64" },
    preferences,
  };
  const cases = [
    ["read", "t3_environment_read", "environment", {}, {
      ...identity,
      machine,
    }],
    ["read", "t3_environment_read", "environment", {}, identity],
    ["listLinks", "t3_environment_links", "links", {}, {
      environmentId: "env-1",
      links: [link],
      notListed: "Ask.",
    }],
    [
      "updatePreferences",
      "t3_environment_preferences_update",
      "preferences",
      { sourceControlWritingStyle: { customInstructions: "" } },
      preferences,
    ],
    ["readTheme", "t3_theme_read", "theme", { themeId: "nightfall" }, {
      ...theme,
      theme: { name: "Nightfall" },
    }],
    ["setTheme", "t3_theme_set", "themeChange", { appearance: "dark" }, {
      appearance: "dark",
      published: false,
    }],
  ] as const;
  for (const [method, tool, spec, args, reply] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ [tool]: [reply] });
      // deno-lint-ignore no-explicit-any
      const { arguments: schema, execute } = methods[method] as any;
      await execute(schema.parse(args), ctx);
      assertEquals(backend.calls, [{ tool, args }]);
      const [{ specName, data }] = written();
      assertEquals(specName, spec);
      resources[spec].schema.parse(data);
    });
  }
});

Deno.test("unlink forgets only the environment it is given", async () => {
  const reply = { environmentId: "env-2", removed: true, endedThere: false };
  const { ctx, backend, written } = setup({ t3_environment_unlink: [reply] });
  const { arguments: schema, execute } = methods.unlink;
  await execute(schema.parse({ linkedEnvironmentId: "env-2" }), ctx);
  assertEquals(backend.calls, [
    { tool: "t3_environment_unlink", args: { environmentId: "env-2" } },
  ]);
  const [{ specName, data }] = written();
  assertEquals(specName, "unlink");
  resources.unlink.schema.parse(data);
  // Swamp merges global arguments into a method's before validating them.
  const merged = schema.safeParse({ environmentId: "env-1" });
  assertEquals(merged.error?.issues.map(({ path }) => path), [
    ["linkedEnvironmentId"],
  ]);
});

Deno.test("updateMcpServer sends values but stores only their source", async () => {
  const server = {
    command: "npx",
    args: ["tracker", "--key=hunter2"],
    env: { KEY: "hunter2", KEPT: { stored: true }, REF: "Bearer ${TOKEN}" },
  };
  const { ctx, backend, written } = setup({
    t3_mcp_server_update: [{
      servers: {
        tracker: { enabled: true, ...server },
        web: {
          enabled: false,
          url: "https://me:hunter2@mcp.example.com/hunter2?key=hunter2",
          headers: { Authorization: "hunter2", Gone: { stored: false } },
          oauth: { clientId: "client", clientSecret: "hunter2" },
        },
        switched: { enabled: false },
      },
    }],
  });
  const args = methods.updateMcpServer.arguments.parse({
    name: "tracker",
    projectId: "p-1",
    server,
  });
  await methods.updateMcpServer.execute(args, ctx);
  assertEquals(backend.calls[0].args, {
    name: "tracker",
    projectId: "p-1",
    server,
  });
  const [{ name, data }] = written();
  assertEquals(name, "mcp-servers-p-1");
  assertEquals(JSON.stringify(data).includes("hunter2"), false);
  const { servers } = resources.mcpServers.schema.parse(data);
  assertEquals(servers.tracker, {
    enabled: true,
    command: "npx",
    argumentCount: 2,
    env: { KEY: "literal", KEPT: "stored", REF: "variable" },
    origin: null,
    headers: {},
    oauthClientId: null,
    oauthClientSecret: null,
  });
  assertEquals(servers.web.origin, "https://mcp.example.com");
  assertEquals(servers.web.headers, {
    Authorization: "literal",
    Gone: "missing",
  });
  assertEquals(servers.web.oauthClientSecret, "literal");
});

Deno.test("removing a server sends null", async () => {
  const { ctx, backend, written } = setup({
    t3_mcp_server_update: [{ servers: {} }],
  });
  const { arguments: schema, execute } = methods.updateMcpServer;
  await execute(schema.parse({ name: "old", server: null }), ctx);
  assertEquals(backend.calls[0].args, { name: "old", server: null });
  assertEquals(written()[0].name, "mcp-servers");
});

Deno.test("listMcpServers also leaves values out", async () => {
  const { ctx, written } = setup({
    t3_mcp_servers_read: [{
      servers: { a: { command: "a", env: { KEY: "hunter2" } } },
    }],
  });
  await methods.listMcpServers.execute({}, ctx);
  const [{ data }] = written();
  resources.mcpServers.schema.parse(data);
  assertEquals(JSON.stringify(data).includes("hunter2"), false);
});

Deno.test("changes that would do nothing are refused before any call", async () => {
  const { ctx, backend } = setup({});
  await assertRejects(
    () => methods.updatePreferences.execute({}, ctx),
    T3CodeError,
    "at least one preference",
  );
  await assertRejects(
    () => methods.setTheme.execute({}, ctx),
    T3CodeError,
    "Set themeId, appearance",
  );
  const unnamed = { theme: { name: "x", appearance: "dark" } };
  await assertRejects(
    () => methods.setTheme.execute(unnamed, ctx),
    T3CodeError,
    "Set themeId to publish",
  );
  assertEquals(backend.calls, []);
});

Deno.test("links and themes never act on the wrong environment", async () => {
  const { ctx, backend } = setup({}, { globals: { environmentId: "env-2" } });
  const calls = [
    () => methods.unlink.execute({ linkedEnvironmentId: "env-3" }, ctx),
    () => methods.listLinks.execute({}, ctx),
    () => methods.setTheme.execute({ themeId: "t3" }, ctx),
  ];
  for (const call of calls) {
    await assertRejects(call, T3CodeError, "cannot act in a linked");
  }
  assertEquals(backend.calls, []);
});
