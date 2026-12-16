// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.4.3";
import { model as checkpoint } from "./checkpoint.ts";
import { model as connector } from "./connector.ts";
import { model as organization } from "./organization.ts";
import { model as service } from "./service.ts";
import { model as sprite } from "./sprite.ts";
import { model as task } from "./task.ts";
import { type Context, type ResourceData } from "./_lib/core.ts";
import { childArgs, type JsonValue, testContext } from "./_lib/test_support.ts";

type Fields = Record<string, boolean>;
type PublicModel = {
  globalArguments: z.ZodObject;
  methods: Record<string, {
    arguments: z.ZodObject;
    execute(args: ResourceData, ctx: Context): Promise<unknown>;
  }>;
};

function fields(schema: z.ZodObject): Fields {
  return Object.fromEntries(
    Object.entries(schema.shape).map(([name, field]) => [
      name,
      !(field as z.ZodType).safeParse(undefined).success,
    ]),
  );
}

const globals = {
  checkpoint: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
    sprite: true,
    name: true,
  },
  connector: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
    name: true,
    provider: true,
  },
  organization: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
  },
  service: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
    sprite: true,
    service_name: true,
  },
  sprite: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
    name: true,
  },
  task: {
    token: true,
    baseUrl: false,
    timeoutMs: false,
    maxResponseBytes: false,
    sprite: true,
    name: true,
  },
} satisfies Record<string, Fields>;

const methods = {
  checkpoint: {
    create: { comment: false },
    get: {},
    restore: {},
    delete: {},
    lookup: { checkpoint_id: true },
  },
  connector: {
    createApiKey: {
      api_key: true,
      access_policy: false,
      base_api_url: false,
      region: false,
    },
    createCustomApi: {
      connector_name: true,
      base_api_url: true,
      access_token: true,
      refresh_token: false,
      description: false,
      auth_method: false,
      auth_header_prefix: false,
      auth_url_path_template: false,
      auth_query_param_name: false,
      auth_custom_header_name: false,
      test_url: false,
      access_policy: false,
    },
    updateCustomApi: {
      connector_name: false,
      base_api_url: false,
      access_token: false,
      refresh_token: false,
      description: false,
      auth_method: false,
      auth_header_prefix: false,
      auth_url_path_template: false,
      auth_query_param_name: false,
      auth_custom_header_name: false,
      test_url: false,
    },
    testCustomApi: {
      base_api_url: false,
      access_token: false,
      auth_method: false,
      auth_header_prefix: false,
      auth_url_path_template: false,
      auth_query_param_name: false,
      auth_custom_header_name: false,
      test_url: false,
    },
    provision: {},
    authorize: {
      scopes: false,
      add_scopes: false,
      redirect_uri: false,
      state: false,
      site_url: false,
      application_name: false,
      auth_redirect: false,
      user_id: false,
    },
    callback: {
      code: false,
      redirect_uri: false,
      access_policy: false,
      credential: false,
      payload: false,
      user_id: false,
    },
    get: {},
    getBalance: {},
    getUsage: {},
    updatePolicy: { access_policy: true },
    delete: {},
    lookup: { id: true },
  },
  organization: {
    exec: {
      cmd: true,
      path: false,
      dir: false,
      env: false,
      input: false,
      select: true,
    },
    listSprites: { prefix: false },
    watchSprites: {
      prefix: false,
      maxSprites: false,
      durationMs: true,
      maxEvents: false,
    },
    setNetworkPolicy: { select: true, policy: true },
    setPrivilegesPolicy: { select: true, policy: true },
    setResourcesPolicy: { select: true, policy: true },
    deletePrivilegesPolicy: { select: true },
    deleteResourcesPolicy: { select: true },
    getNetworkPolicy: { select: true },
    getPrivilegesPolicy: { select: true },
    getResourcesPolicy: { select: true },
    upgrade: { select: true, version: false },
    restart: { select: true },
    createCheckpoint: { select: true, comment: false },
    putService: {
      select: true,
      service_name: true,
      service: true,
      duration: false,
    },
    startService: { select: true, service_name: true, duration: false },
    stopService: { select: true, service_name: true, timeout: false },
    restartService: { select: true, service_name: true, duration: false },
    deleteService: { select: true, service_name: true },
    listConnectors: { provider: false },
    getUsage: { start: true, end: false, interval: false, group_by: false },
    listUsageSprites: { start: true, end: false },
    getSpriteUsage: { sprite: true, start: true, end: false, interval: false },
  },
  service: {
    put: { service: true, duration: false },
    get: {},
    start: { duration: false },
    stop: { timeout: false },
    restart: { duration: false },
    logs: { lines: false, duration: false },
    signal: { signal: true },
    delete: {},
  },
  sprite: {
    create: {
      config: false,
      environment: false,
      url_settings: false,
      labels: false,
      wait_for_capacity: false,
      runtime: false,
      start: false,
    },
    lookup: {},
    update: { url_settings: false, labels: false },
    upgrade: { version: false },
    restart: {},
    probeUrl: {},
    delete: {},
    listCheckpoints: { includeAuto: false, includeUnhealthy: false },
    listCheckpointHistory: { history: true },
    controlExec: { operations: true },
    exec: {
      cmd: true,
      path: false,
      dir: false,
      env: false,
      input: false,
      failOnNonZero: false,
      tty: false,
      rows: false,
      cols: false,
      detachable: false,
      cc: false,
      max_run_after_disconnect: false,
      closeStdin: false,
      actions: false,
      detachAfterMs: false,
    },
    attach: {
      session_id: true,
      input: false,
      failOnNonZero: false,
      tty: false,
      rows: false,
      cols: false,
      detachable: false,
      cc: false,
      max_run_after_disconnect: false,
      closeStdin: false,
      actions: false,
      detachAfterMs: false,
    },
    execHttp: {
      cmd: true,
      path: false,
      dir: false,
      env: false,
      input: false,
      failOnNonZero: false,
    },
    listSessions: {},
    killSession: { session_id: true, signal: false, timeout: false },
    listFiles: {
      workingDir: false,
      path: true,
      recursive: false,
      pattern: false,
    },
    readFile: {
      workingDir: false,
      path: true,
      offset: false,
      length: false,
    },
    writeFile: {
      workingDir: false,
      path: true,
      content: true,
      mode: false,
      mkdir: false,
      asRoot: false,
    },
    deleteFile: {
      workingDir: false,
      path: true,
      recursive: false,
      asRoot: false,
    },
    copyFile: {
      source: true,
      dest: true,
      preserveAttrs: false,
      workingDir: false,
      recursive: false,
      asRoot: false,
    },
    renameFile: {
      source: true,
      dest: true,
      workingDir: false,
      asRoot: false,
    },
    chmodFile: {
      workingDir: false,
      path: true,
      recursive: false,
      asRoot: false,
      mode: true,
    },
    chownFile: {
      workingDir: false,
      path: true,
      recursive: false,
      asRoot: false,
      uid: false,
      gid: false,
    },
    watch: {
      paths: true,
      recursive: false,
      workingDir: false,
      durationMs: true,
      maxEvents: false,
    },
    getNetworkPolicy: {},
    setNetworkPolicy: { rules: true },
    getPrivilegesPolicy: {},
    setPrivilegesPolicy: {
      profile: false,
      devices: false,
      noNewPrivileges: false,
    },
    deletePrivilegesPolicy: {},
    getResourcesPolicy: {},
    setResourcesPolicy: { memory: false },
    deleteResourcesPolicy: {},
    watchPorts: { durationMs: true, maxEvents: false },
    proxy: {
      localPort: true,
      host: true,
      port: true,
      durationMs: true,
      maxConnections: false,
    },
    listServices: {},
    listTasks: {},
    gatewayList: {},
    gatewayRequest: {
      provider: true,
      connection_id: true,
      providerPath: true,
      method: true,
      headers: false,
      input: false,
    },
  },
  task: {
    create: { expire: true },
    get: {},
    refresh: { expire: true },
    delete: {},
  },
} satisfies Record<string, Record<string, Fields>>;

const models: Array<[keyof typeof globals, PublicModel]> = [
  ["checkpoint", checkpoint],
  ["connector", connector],
  ["organization", organization],
  ["service", service],
  ["sprite", sprite],
  ["task", task],
];

Deno.test("published model argument contracts are exact", () => {
  for (const [name, model] of models) {
    assertEquals(
      fields(model.globalArguments),
      globals[name],
      `${name} globals`,
    );
    assertEquals(
      Object.keys(model.methods),
      Object.keys(methods[name]),
      `${name} methods`,
    );
    for (
      const [methodName, expected] of Object.entries(methods[name])
    ) {
      assertEquals(
        fields(model.methods[methodName].arguments),
        expected,
        `${name}.${methodName} arguments`,
      );
    }
  }
});

const globalValues = {
  token: "test-token",
  baseUrl: "https://api.sprites.dev",
  timeoutMs: 30_000,
  maxResponseBytes: 1_000_000,
  name: "local-instance",
  sprite: "demo",
  service_name: "web",
  provider: "custom_api",
} satisfies Record<string, JsonValue>;
type JsonObject = { [key: string]: JsonValue | undefined };
/** The smallest valid arguments for each method that requires some. */
const minimal = new Map<string, JsonObject>(Object.entries({
  "checkpoint.lookup": { checkpoint_id: "v1" },
  "connector.createApiKey": { api_key: "k" },
  "connector.createCustomApi": {
    connector_name: "crm",
    base_api_url: "https://crm.example.com",
    access_token: "a",
  },
  "connector.updateCustomApi": { description: "CRM" },
  "connector.callback": { code: "c" },
  "connector.updatePolicy": { access_policy: {} },
  "connector.lookup": { id: "c1" },
  "organization.exec": { cmd: ["true"] },
  "organization.watchSprites": { durationMs: 1 },
  "organization.setNetworkPolicy": { policy: { rules: [] } },
  "organization.setPrivilegesPolicy": { policy: {} },
  "organization.setResourcesPolicy": { policy: {} },
  "organization.putService": { service_name: "web", service: { cmd: "true" } },
  "organization.startService": { service_name: "web" },
  "organization.stopService": { service_name: "web" },
  "organization.restartService": { service_name: "web" },
  "organization.deleteService": { service_name: "web" },
  "organization.getUsage": { start: "2026-01-01T00:00:00Z" },
  "organization.listUsageSprites": { start: "2026-01-01T00:00:00Z" },
  "organization.getSpriteUsage": {
    sprite: "demo",
    start: "2026-01-01T00:00:00Z",
  },
  "service.put": { service: { cmd: "true" } },
  "service.signal": { signal: "TERM" },
  "sprite.update": { labels: [] },
  "sprite.listCheckpointHistory": { history: "v1" },
  "sprite.controlExec": { operations: [{ cmd: ["true"] }] },
  "sprite.exec": { cmd: ["true"] },
  "sprite.attach": { session_id: "1" },
  "sprite.execHttp": { cmd: ["true"] },
  "sprite.killSession": { session_id: "1" },
  "sprite.listFiles": { path: "/" },
  "sprite.readFile": { path: "a" },
  "sprite.writeFile": { path: "a", content: { kind: "text", text: "" } },
  "sprite.deleteFile": { path: "a" },
  "sprite.copyFile": { source: "a", dest: "b" },
  "sprite.renameFile": { source: "a", dest: "b" },
  "sprite.chmodFile": { path: "a", mode: "644" },
  "sprite.chownFile": { path: "a", uid: 0 },
  "sprite.watch": { paths: ["a"], durationMs: 1 },
  "sprite.setNetworkPolicy": { rules: [] },
  "sprite.watchPorts": { durationMs: 1 },
  "sprite.proxy": {
    localPort: 8080,
    host: "localhost",
    port: 80,
    durationMs: 1,
  },
  "sprite.gatewayRequest": {
    provider: "p",
    connection_id: "c",
    providerPath: "/v1",
    method: "GET",
  },
  "task.create": { expire: "5m" },
  "task.refresh": { expire: "5m" },
}));

Deno.test("every method works with Swamp's merged global arguments and rejects unknown ones", async () => {
  for (const [modelName, model] of models) {
    const globalNames = Object.keys(model.globalArguments.shape);
    const merged = Object.fromEntries(
      Object.entries(globalValues).filter(([name]) =>
        globalNames.includes(name)
      ),
    );
    for (const [methodName, method] of Object.entries(model.methods)) {
      const label = `${modelName}.${methodName}`;
      const declared = Object.keys(method.arguments.shape);
      assertEquals(
        declared.filter((name) => globalNames.includes(name)),
        [],
        `${label} arguments that would take a global argument's value`,
      );
      const args = { ...minimal.get(label) };
      if (declared.includes("select")) args.select = { all: true };
      const accepted = method.arguments.safeParse({ ...merged, ...args });
      assertEquals(accepted.error?.issues, undefined, label);
      assertEquals(
        Object.keys(accepted.data ?? {}).filter((name) =>
          !declared.includes(name)
        ),
        [],
        `${label} must not receive global arguments`,
      );
      const rejected = method.arguments.safeParse({
        ...merged,
        ...args,
        misspelled: "value",
      });
      assertEquals(
        rejected.error?.issues.map((issue) =>
          issue.code === "unrecognized_keys" ? issue.keys : issue.code
        ),
        [["misspelled"]],
        label,
      );
      assertEquals(
        rejected.error?.message.includes(String(merged.token)),
        false,
        label,
      );
      // No response is mocked: each is refused before any request.
      for (const name of globalNames) {
        const replaced = method.arguments.parse({
          ...merged,
          ...args,
          [name]: "other-value",
        });
        const refused = await assertRejects(
          () =>
            method.execute(
              replaced,
              testContext({ ...childArgs, ...merged }),
            ),
          Error,
          `Unrecognized arguments: "${name}"`,
        );
        assertEquals(refused.message.includes("other-value"), false, label);
      }
      const described = z.toJSONSchema(method.arguments, { io: "input" });
      assertEquals(described.additionalProperties, false, label);
      assertEquals(
        Object.keys(described.properties ?? {}),
        declared,
        label,
      );
    }
  }
});

Deno.test("nested input objects reject unknown fields instead of dropping them", () => {
  const cases = [
    [sprite, "create", { url_settings: { auht: "public" } }],
    [sprite, "create", { config: { ram: 512 } }],
    [sprite, "update", { url_settings: { auht: "public" } }],
    [sprite, "writeFile", {
      path: "a",
      content: { kind: "text", text: "", encoding: "utf-8" },
    }],
    [sprite, "exec", {
      cmd: ["true"],
      actions: [{ type: "eof", atMs: 0, after: 1 }],
    }],
    [service, "put", { service: { cmd: "true", port: 8080 } }],
    [organization, "putService", {
      select: { all: true },
      service_name: "web",
      service: { cmd: "true", port: 8080 },
    }],
  ] as const;
  for (const [model, name, args] of cases) {
    const { methods }: PublicModel = model;
    const issue = methods[name].arguments.safeParse(args).error?.issues[0];
    assertEquals(issue?.code, "unrecognized_keys", name);
  }
});

/** Argument objects whose field names the caller chooses. */
const openArguments = ["env", "environment", "headers"];

/** Names of the fields that hold an object with undeclared keys. */
function openObjects(node: z.core.JSONSchema._JSONSchema, name = ""): string[] {
  if (node === true || node === false) return [];
  const { properties = {}, items, additionalProperties } = node;
  const open = node.type === "object" && additionalProperties !== false;
  const unnamed = [items, node.anyOf, node.oneOf, node.allOf].flat()
    .filter((child) => child !== undefined);
  return [
    ...(open ? [name] : []),
    ...Object.entries(properties).flatMap(([key, child]) =>
      openObjects(child, key)
    ),
    ...unnamed.flatMap((child) => openObjects(child, name)),
  ];
}

Deno.test("every nested input object is strict unless its fields are free-form", () => {
  const open = models.flatMap(([, model]) =>
    Object.values(model.methods).flatMap((method) =>
      openObjects(z.toJSONSchema(method.arguments, { io: "input" }))
    )
  );
  assertEquals([...new Set(open)].sort(), openArguments);
});
