// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import { CloudflareClient } from "./_lib/cloudflare.ts";
import { run } from "./_lib/commands.ts";
import type { Globals } from "./_lib/context.ts";
import {
  CloudflareError,
  CommandError,
  PoolError,
  ServeConfigError,
  WorkerFailedError,
} from "./_lib/errors.ts";
import { APP, type JsonRecord } from "./_lib/schemas.ts";
import {
  ACCOUNT,
  API_TOKEN,
  asServe,
  call,
  FakeCloudflare,
  FakeCommands,
  fakeHost,
  FakePoolApp,
  LOGIN_TOKEN,
  SERVE_URL,
  Store,
  TOKEN,
  VERSIONS,
  withOutside,
} from "./_lib/test_support.ts";
import { behavior } from "./pool.ts";

const WRANGLER = JSON.parse(
  await Deno.readTextFile(new URL("../../app/wrangler.json", import.meta.url)),
) as { vars: Record<string, string> };

type ArgumentValue =
  | string
  | number
  | boolean
  | undefined
  | { [key: string]: ArgumentValue };
type BadArguments = { [key: string]: ArgumentValue };

const GLOBALS: Partial<Globals> = {
  appName: "test-workers",
  token: TOKEN,
  serveUrl: SERVE_URL,
  accountId: ACCOUNT,
  apiToken: API_TOKEN,
};

const GLOBAL_VALUES = {
  appName: "test-workers",
  url: "https://app.example.com",
  token: TOKEN,
  serveUrl: SERVE_URL,
  serveHeaders: {
    "CF-Access-Client-Id": "client-id",
    "CF-Access-Client-Secret": "client-secret",
  },
  tokenVault: "default",
  accountId: ACCOUNT,
  apiToken: API_TOKEN,
  timeoutMs: 30_000,
};

/** The outside a deploy or delete test runs with. */
function deploymentOutside(
  commands: FakeCommands,
  cloudflare: FakeCloudflare,
  hostEnv: Record<string, string> = {},
) {
  const host = fakeHost({
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    SWAMP_BUILD_VERSION: WRANGLER.vars.SWAMP_VERSION,
    ...hostEnv,
  });
  return { run: commands.run, host, apiUrl: cloudflare.apiUrl, env: {} };
}

/** The commands that ran Wrangler, without its node wrapper. */
const wranglerCommands = (commands: FakeCommands) =>
  commands.commands.filter(({ program, args }) =>
    program === "node" && args[0] === "node_modules/wrangler/bin/wrangler.js"
  );

/** The app's info, as `wrangler.json` describes it. */
const deployedInfo = () => ({
  swampVersion: WRANGLER.vars.SWAMP_VERSION,
  codexVersion: WRANGLER.vars.CODEX_VERSION,
  claudeVersion: WRANGLER.vars.CLAUDE_VERSION,
  maxWorkers: 2,
});

/** A deployment record for a delete to update. */
function deploymentRecord(url: string) {
  return {
    appName: "test-workers",
    url,
    status: "deployed",
    swampVersion: VERSIONS.swampVersion,
    codexVersion: VERSIONS.codexVersion,
    claudeVersion: VERSIONS.claudeVersion,
    maxWorkers: 5,
    versionId: "version-1",
    updatedAt: new Date().toISOString(),
  };
}

Deno.test("every method takes its own arguments and refuses unknown ones", async (t) => {
  const cases = [
    ["deploy", behavior.methods.deploy, {}],
    ["launch", behavior.methods.launch, { name: "nightly", maxDispatches: 1 }],
    ["stop", behavior.methods.stop, { name: "nightly" }],
    ["status", behavior.methods.status, {}],
    ["delete", behavior.methods.delete, {}],
  ] as const;
  for (const [name, method, minimal] of cases) {
    await t.step(name, async () => {
      const schema = method.arguments as z.ZodObject;
      const declared = Object.keys(schema.shape);
      const merged = { ...GLOBAL_VALUES, ...minimal };
      const accepted = schema.safeParse(merged);
      assertEquals(accepted.error?.issues, undefined);
      const received = Object.keys(accepted.data ?? {});
      assertEquals(received.filter((key) => !declared.includes(key)), []);
      const { error } = schema.safeParse({ ...merged, misspelled: "value" });
      assertEquals(
        error?.issues.map((issue) =>
          issue.code === "unrecognized_keys" ? issue.keys : issue.code
        ),
        [["misspelled"]],
      );
      assertEquals(error?.message.includes(TOKEN), false);

      const replaced = schema.parse({
        ...merged,
        token: "other-token-value-0123456789-abcdef",
      });
      const execute = method.execute as (
        args: JsonRecord,
        ctx: { globalArgs: Globals },
      ) => Promise<unknown>;
      const refused = await assertRejects(
        () => execute(replaced, { globalArgs: GLOBAL_VALUES }),
        PoolError,
        'Unrecognized arguments: "token"',
      );
      assertEquals(refused.message.includes("other-token"), false);

      const described = z.toJSONSchema(schema, { io: "input" });
      assertEquals(described.additionalProperties, false);
      assertEquals(Object.keys(described.properties ?? {}), declared);
    });
  }
});

Deno.test("argument schemas refuse values the app cannot use", async (t) => {
  const methods = behavior.methods;
  const globals = behavior.globalArguments;
  const bad: [string, z.ZodObject, BadArguments][] = [
    ["deploy maxWorkers 0", methods.deploy.arguments, { maxWorkers: 0 }],
    ["deploy maxWorkers 51", methods.deploy.arguments, { maxWorkers: 51 }],
    ["deploy bad swampVersion", methods.deploy.arguments, {
      swampVersion: "bad!",
    }],
    ["launch without maxDispatches", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: undefined,
    }],
    ["launch bad name", methods.launch.arguments, {
      name: "Nightly",
      maxDispatches: 1,
    }],
    ["launch workers 0", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      workers: 0,
    }],
    ["launch workers 11", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      workers: 11,
    }],
    ["launch launch label", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      labels: { launch: "other" },
    }],
    ["launch bad label value", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      labels: { pool: "no spaces" },
    }],
    ["launch bad instance", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      instance: "huge",
    }],
    ["launch short idle timeout", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      idleTimeoutMs: 9_999,
    }],
    ["launch short lifetime", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1,
      lifetimeMs: 59_999,
    }],
    ["launch maxDispatches 0", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 0,
    }],
    ["launch maxDispatches 1001", methods.launch.arguments, {
      name: "nightly",
      maxDispatches: 1001,
    }],
    ["stop negative grace", methods.stop.arguments, { graceMs: -1 }],
    ["stop long grace", methods.stop.arguments, { graceMs: 20_001 }],
    ["stop bad name", methods.stop.arguments, { name: "Bad" }],
    ["delete non-boolean force", methods.delete.arguments, { force: "yes" }],
    ["global bad appName", globals, { appName: "Bad" }],
    ["global short token", globals, { token: "short" }],
    ["global unsafe serveUrl", globals, { serveUrl: "http://example.com" }],
    ["global url with credentials", globals, {
      url: "https://user:pass@app.example.com",
    }],
    ["global url with query", globals, { url: "https://app.example.com?x=1" }],
    ["global bad header name", globals, {
      serveHeaders: { "bad header": "x" },
    }],
    ["global bad accountId", globals, { accountId: "abc" }],
    ["global short apiToken", globals, { apiToken: "short" }],
    ["global short timeout", globals, { timeoutMs: 999 }],
  ];
  for (const [name, schema, value] of bad) {
    await t.step(name, () => {
      const base = schema === globals
        ? { token: TOKEN, serveUrl: SERVE_URL }
        : schema === methods.launch.arguments
        ? { name: "nightly", maxDispatches: 1 }
        : {};
      assertEquals(
        schema.safeParse({ ...base, ...value }).success,
        false,
      );
    });
  }
  const store = new Store();
  const ctx = store.context({
    url: "http://127.0.0.1:1",
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  await assertRejects(
    () => call.stop({}, ctx),
    PoolError,
    "Give either name or all=true.",
  );
  await assertRejects(
    () => call.stop({ name: "nightly", all: true }, ctx),
    PoolError,
    "Give either name or all=true.",
  );
  await assertRejects(
    () =>
      call.launch({
        name: "nightly",
        maxDispatches: 1,
        idleTimeoutMs: 300_000,
        lifetimeMs: 60_000,
      }, ctx),
    PoolError,
    "idleTimeoutMs is longer than lifetimeMs",
  );
});

Deno.test("deploy and delete use Wrangler's login when credentials are not given", async () => {
  await using cloudflare = new FakeCloudflare({ apiToken: LOGIN_TOKEN });
  await using app = new FakePoolApp({ info: deployedInfo() });
  const commands = new FakeCommands(cloudflare);
  commands.workerUrl = app.url;
  const store = new Store();
  const ctx = store.context({
    appName: "test-workers",
    token: TOKEN,
    serveUrl: SERVE_URL,
    url: app.url,
  });
  const outside = deploymentOutside(commands, cloudflare, {
    XDG_CONFIG_HOME: "/nonexistent/xdg",
  });
  await withOutside(outside, async () => {
    const result = await call.deploy({
      maxWorkers: 2,
      swampVersion: WRANGLER.vars.SWAMP_VERSION,
    }, ctx);
    assertEquals(result.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deployed");
    assertEquals(commands.secretsFiles, [{ POOL_TOKEN: TOKEN }]);
    assertEquals(cloudflare.calls.length > 0, true);
    assertEquals(
      cloudflare.calls.every(({ authorization }) =>
        authorization === `Bearer ${LOGIN_TOKEN}`
      ),
      true,
    );

    const wrangler = wranglerCommands(commands);
    assertEquals(
      wrangler.filter(({ args }) => args[1] === "whoami").length,
      1,
    );
    assertEquals(
      wrangler.filter(({ args }) => args[1] === "auth" && args[2] === "token")
        .length,
      1,
    );
    for (const command of wrangler) {
      assertEquals(command.env.CLOUDFLARE_API_TOKEN, undefined);
      assertEquals(command.env.HOME, "/nonexistent");
      assertEquals(command.env.XDG_CONFIG_HOME, "/nonexistent/xdg");
    }
    const deployCommand = wrangler.find(({ args }) => args[1] === "deploy");
    assert(deployCommand);
    assertEquals(deployCommand.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assert(deployCommand.secrets.includes(LOGIN_TOKEN));
    assert(deployCommand.secrets.includes(TOKEN));

    const image = "test-workers-workercontainer-worker";
    commands.addImage(image, "tag1", "sha256:login");
    const removed = await call.delete({ force: true }, ctx);
    assertEquals(removed.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deleted");
    assertEquals(commands.deletedImages, [`${image}:tag1`]);
    assertEquals(cloudflare.workers.has("test-workers"), false);
    assertEquals(
      cloudflare.calls.every(({ authorization }) =>
        authorization === `Bearer ${LOGIN_TOKEN}`
      ),
      true,
    );
    for (const command of wranglerCommands(commands)) {
      assertEquals(command.env.CLOUDFLARE_API_TOKEN, undefined);
      assertEquals(command.env.HOME, "/nonexistent");
    }
    assert(
      wranglerCommands(commands).some(({ args, secrets }) =>
        args[1] === "containers" && secrets.includes(LOGIN_TOKEN)
      ),
    );
  });

  const visible = [
    ...store.logs,
    JSON.stringify(store.writes),
    ...commands.configs,
    ...commands.commands.flatMap(({ args, env }) => [
      ...args,
      ...Object.values(env),
    ]),
  ].join("\n");
  assertEquals(visible.includes(LOGIN_TOKEN), false);
  assertEquals(store.logs.join("\n").includes(LOGIN_TOKEN), false);
});

Deno.test("a login with several accounts and no accountId fails before anything changes", async (t) => {
  await t.step("fails clearly", async () => {
    await using cloudflare = new FakeCloudflare({ apiToken: LOGIN_TOKEN });
    const commands = new FakeCommands(cloudflare);
    commands.loginAccounts = [ACCOUNT, "fedcba9876543210fedcba9876543210"];
    const store = new Store();
    const ctx = store.context({
      appName: "test-workers",
      token: TOKEN,
      serveUrl: SERVE_URL,
    });
    await withOutside(
      deploymentOutside(commands, cloudflare),
      async () => {
        for (
          const attempt of [
            () =>
              call.deploy({
                maxWorkers: 2,
                swampVersion: WRANGLER.vars.SWAMP_VERSION,
              }, ctx),
            () => call.delete({ force: true }, ctx),
          ]
        ) {
          const error = await assertRejects(
            attempt,
            PoolError,
            "2 Cloudflare accounts",
          );
          assert(error.message.includes("Set accountId"));
        }
      },
    );
    assertEquals(cloudflare.calls, []);
    assertEquals(store.writes, []);
    const wrangler = wranglerCommands(commands);
    assert(wrangler.length > 0);
    assertEquals(wrangler.every(({ args }) => args[1] === "whoami"), true);
  });

  await t.step("CLOUDFLARE_ACCOUNT_ID selects the account", async () => {
    await using cloudflare = new FakeCloudflare({ apiToken: LOGIN_TOKEN });
    await using app = new FakePoolApp({ info: deployedInfo() });
    const commands = new FakeCommands(cloudflare);
    commands.loginAccounts = [ACCOUNT, "fedcba9876543210fedcba9876543210"];
    commands.workerUrl = app.url;
    const store = new Store();
    const ctx = store.context({
      appName: "test-workers",
      token: TOKEN,
      serveUrl: SERVE_URL,
      url: app.url,
    });
    await withOutside(
      deploymentOutside(commands, cloudflare, {
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      }),
      () =>
        call.deploy({
          maxWorkers: 2,
          swampVersion: WRANGLER.vars.SWAMP_VERSION,
        }, ctx),
    );
    assertEquals(store.latest("deployment")?.status, "deployed");
    const wrangler = wranglerCommands(commands);
    assertEquals(wrangler.every(({ args }) => args[1] !== "whoami"), true);
    assert(
      wrangler.some(({ args }) => args[1] === "auth" && args[2] === "token"),
    );
    const deployCommand = wrangler.find(({ args }) => args[1] === "deploy");
    assert(deployCommand);
    assertEquals(deployCommand.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assertEquals(deployCommand.env.CLOUDFLARE_API_TOKEN, undefined);
  });
});

Deno.test("given accountId and apiToken are used without reading Wrangler's login", async () => {
  await using cloudflare = new FakeCloudflare();
  await using app = new FakePoolApp({ info: deployedInfo() });
  const commands = new FakeCommands(cloudflare);
  commands.workerUrl = app.url;
  commands.loginAccounts = [ACCOUNT, "fedcba9876543210fedcba9876543210"];
  commands.loginToken = LOGIN_TOKEN;
  const store = new Store();
  const ctx = store.context({ ...GLOBALS, url: app.url });
  await withOutside(
    deploymentOutside(commands, cloudflare),
    () =>
      call.deploy({
        maxWorkers: 2,
        swampVersion: WRANGLER.vars.SWAMP_VERSION,
      }, ctx),
  );
  assertEquals(store.latest("deployment")?.status, "deployed");
  const wrangler = wranglerCommands(commands);
  assertEquals(
    wrangler.some(({ args }) => args[1] === "whoami" || args[1] === "auth"),
    false,
  );
  const deployCommand = wrangler.find(({ args }) => args[1] === "deploy");
  assert(deployCommand);
  assertEquals(deployCommand.env.CLOUDFLARE_API_TOKEN, API_TOKEN);
  assertEquals(deployCommand.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
  assert(deployCommand.secrets.includes(API_TOKEN));
  assert(
    cloudflare.calls.every(({ authorization }) =>
      authorization === `Bearer ${API_TOKEN}`
    ),
  );
});

Deno.test("Cloudflare API errors redact a token taken from Wrangler's login", async () => {
  await using cloudflare = new FakeCloudflare({ apiToken: LOGIN_TOKEN });
  cloudflare.faults.push(() =>
    Response.json(
      { success: false, errors: [{ message: `bad token ${LOGIN_TOKEN}` }] },
      { status: 500 },
    )
  );
  const commands = new FakeCommands(cloudflare);
  const store = new Store();
  const ctx = store.context({
    appName: "test-workers",
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  await withOutside(
    deploymentOutside(commands, cloudflare),
    async () => {
      const error = await assertRejects(
        () =>
          call.deploy({
            maxWorkers: 2,
            swampVersion: WRANGLER.vars.SWAMP_VERSION,
          }, ctx),
        CloudflareError,
        "[redacted]",
      );
      assert(error.message.includes("[redacted]"));
      assertEquals(error.message.includes(LOGIN_TOKEN), false);
    },
  );
  assertEquals(store.writes, []);
  assertEquals(store.logs.join("\n").includes(LOGIN_TOKEN), false);
});

Deno.test("deploy and delete refuse a Worker the behavior did not make", async () => {
  await using cloudflare = new FakeCloudflare();
  cloudflare.addForeignWorker("test-workers");
  const commands = new FakeCommands(cloudflare);
  const store = new Store();
  const ctx = store.context({
    ...GLOBALS,
    url: "https://app.example.com",
  });
  await withOutside(deploymentOutside(commands, cloudflare), async () => {
    await assertRejects(
      () => call.deploy({ maxWorkers: 2 }, ctx),
      PoolError,
      "is not a pool app",
    );
    await assertRejects(
      () => call.delete({ force: true }, ctx),
      PoolError,
      "is not a pool app",
    );
  });
  assertEquals(commands.commands, []);
  assertEquals(store.writes, []);
  assertEquals(cloudflare.called("GET").length, 2);
  assertEquals(cloudflare.called("DELETE"), []);
});

Deno.test("deploy sends the pool token only as a secret and records the deployment", async () => {
  await using cloudflare = new FakeCloudflare();
  await using app = new FakePoolApp({
    info: {
      swampVersion: WRANGLER.vars.SWAMP_VERSION,
      codexVersion: WRANGLER.vars.CODEX_VERSION,
      claudeVersion: WRANGLER.vars.CLAUDE_VERSION,
      maxWorkers: 3,
    },
  });
  const commands = new FakeCommands(cloudflare);
  commands.workerUrl = app.url;
  const store = new Store();
  const ctx = store.context({ ...GLOBALS, url: app.url });
  const result = await withOutside(
    deploymentOutside(commands, cloudflare),
    () =>
      call.deploy({
        maxWorkers: 3,
        swampVersion: WRANGLER.vars.SWAMP_VERSION,
      }, ctx),
  );
  assertEquals(result.dataHandles.map(({ name }) => name), ["deployment"]);
  const record = store.latest("deployment")!;
  behavior.resources.deployment.schema.parse(record);
  assertEquals(record.appName, "test-workers");
  assertEquals(record.url, app.url);
  assertEquals(record.status, "deployed");
  assertEquals(record.maxWorkers, 3);
  assertEquals(record.swampVersion, WRANGLER.vars.SWAMP_VERSION);
  assertEquals(record.codexVersion, WRANGLER.vars.CODEX_VERSION);
  assertEquals(record.claudeVersion, WRANGLER.vars.CLAUDE_VERSION);
  assertEquals(record.versionId, commands.versionId);

  assertEquals(commands.secretsFiles, [{ POOL_TOKEN: TOKEN }]);
  assertEquals(commands.secretsFileModes[0] & 0o077, 0);
  const bindings = cloudflare.workers.get("test-workers")?.bindings ?? [];
  assertEquals(
    bindings.filter(({ name }) => name === "POOL_TOKEN").map(({ type }) =>
      type
    ),
    ["secret_text"],
  );
  assertEquals(
    bindings.filter(({ type, text }) =>
      type === "plain_text" && text === TOKEN
    ),
    [],
  );
  const plain = Object.fromEntries(
    bindings.filter(({ type }) => type === "plain_text")
      .map(({ name, text }) => [name, text]),
  );
  assertEquals(plain.APP, APP);
  assertEquals(plain.SWAMP_VERSION, WRANGLER.vars.SWAMP_VERSION);
  assertEquals(plain.MAX_WORKERS, "3");
  const config = JSON.parse(commands.configs[0]);
  assertEquals(config.name, "test-workers");
  assertEquals(config.containers[0].name, "test-workers-workercontainer");
  assertEquals(config.containers[0].images.worker, {
    dockerfile: "../image/Dockerfile",
  });

  const visible = [
    ...commands.commands.flatMap(({ args, env }) => [
      ...args,
      ...Object.values(env),
    ]),
    ...store.logs,
    JSON.stringify(store.writes),
    ...commands.configs,
  ].join("\n");
  assertEquals(visible.includes(TOKEN), false);
  assert(commands.commands.every(({ secrets }) => secrets.includes(TOKEN)));

  const root = commands.commands.find(({ program, args }) =>
    program === "node" && args[0] === "node_modules/wrangler/bin/wrangler.js"
  )?.cwd?.replace(/\/app$/, "");
  assert(root);
  await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
});

Deno.test("deploying again replaces the same app and another version builds that image", async () => {
  await using cloudflare = new FakeCloudflare();
  await using app = new FakePoolApp({
    info: {
      swampVersion: WRANGLER.vars.SWAMP_VERSION,
      codexVersion: WRANGLER.vars.CODEX_VERSION,
      claudeVersion: WRANGLER.vars.CLAUDE_VERSION,
      maxWorkers: 2,
    },
  });
  const commands = new FakeCommands(cloudflare);
  commands.workerUrl = app.url;
  const store = new Store();
  const ctx = store.context({ ...GLOBALS, url: app.url });
  await withOutside(deploymentOutside(commands, cloudflare), async () => {
    await call.deploy({ maxWorkers: 2 }, ctx);
    await call.deploy({ maxWorkers: 2 }, ctx);
    assertEquals(cloudflare.workers.size, 1);
    assertEquals(cloudflare.applications.size, 1);
    assertEquals(
      commands.configs.filter((config) => !config.includes("build_vars"))
        .length,
      2,
    );
    app.info.swampVersion = "20200101.000000.0";
    await call.deploy(
      { maxWorkers: 2, swampVersion: "20200101.000000.0" },
      ctx,
    );
  });
  assertEquals(cloudflare.workers.size, 1);
  assertEquals(cloudflare.applications.size, 1);
  const last = JSON.parse(commands.configs.at(-1)!);
  assertEquals(last.containers[0].images.worker, {
    dockerfile: "../image/Dockerfile",
    build_vars: { SWAMP_IMAGE: "swampclub/swamp:20200101.000000.0" },
  });
  assertEquals(
    store.writes.filter(({ spec }) => spec === "deployment").length,
    3,
  );
  assertEquals(store.latest("deployment")?.swampVersion, "20200101.000000.0");
  assertEquals(store.latest("deployment")?.status, "deployed");
});

Deno.test("delete asks first, removes only its own app and images, and repeats cleanly", async () => {
  await using cloudflare = new FakeCloudflare();
  await using app = new FakePoolApp();
  const commands = new FakeCommands(cloudflare);
  cloudflare.addOwnedWorker("test-workers");
  cloudflare.addContainer("test-workers");
  cloudflare.addForeignWorker("other-workers");
  cloudflare.addContainer("other-workers");
  const ownImage = "test-workers-workercontainer-worker";
  commands.addImage(ownImage, "tag1", "sha256:same");
  commands.addImage(ownImage, "tag2", "sha256:same");
  commands.addImage(ownImage, "tag3", "sha256:other");
  commands.addImage(
    "other-workers-workercontainer-worker",
    "keep",
    "sha256:keep",
  );
  const store = new Store();
  const ctx = store.context({ ...GLOBALS, url: app.url });
  await ctx.writeResource(
    "deployment",
    "deployment",
    deploymentRecord(app.url),
  );
  app.launches.set("l1", {
    id: "l1",
    spec: {
      name: "busy",
      serveUrl: SERVE_URL,
      instance: "standard-1",
      maxDispatches: 1,
      idleTimeoutMs: 300_000,
      lifetimeMs: 3_600_000,
    },
    createdAt: new Date().toISOString(),
    over: false,
    workers: [{ id: "l1-1", state: "running" }],
  });
  await withOutside(deploymentOutside(commands, cloudflare), async () => {
    await assertRejects(
      () => call.delete({}, ctx),
      PoolError,
      "Workers are still running",
    );
    assertEquals(cloudflare.called("DELETE"), []);
    assertEquals(store.latest("deployment")?.status, "deployed");

    const result = await call.delete({ force: true }, ctx);
    assertEquals(result.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deleted");
    behavior.resources.deployment.schema.parse(store.latest("deployment"));

    const deletes = cloudflare.called("DELETE").map(({ path }) => path);
    assert(deletes[0]?.includes("/containers/applications/app-test-workers"));
    assert(deletes.at(-1)?.includes("/workers/scripts/test-workers"));
    assert(deletes.every((path) => !path.includes("other-workers")));
    assertEquals(cloudflare.workers.has("test-workers"), false);
    assertEquals(cloudflare.workers.has("other-workers"), true);
    assertEquals(cloudflare.applications.has("app-test-workers"), false);
    assertEquals(cloudflare.applications.has("app-other-workers"), true);
    assertEquals(
      [...commands.images.keys()],
      ["other-workers-workercontainer-worker:keep"],
    );
    assertEquals(commands.deletedImages, [
      `${ownImage}:tag1`,
      `${ownImage}:tag3`,
    ]);
    assert(
      store.logs.some((line) =>
        line.includes("Deleted the image") && line.includes("tag1")
      ),
    );
    assert(
      store.logs.some((line) =>
        line.includes("Deleted the image") && line.includes("tag3")
      ),
    );
    assertEquals(store.logs.join("\n").includes(TOKEN), false);

    const before = commands.commands.length;
    const deleteCount = cloudflare.called("DELETE").length;
    const again = await call.delete({ force: true }, ctx);
    assertEquals(again.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deleted");
    assertEquals(commands.commands.length, before);
    assertEquals(cloudflare.called("DELETE").length, deleteCount);
    assert(store.logs.some((line) => line.includes("There is no app")));
  });
});

Deno.test("deleting again is fine, even with a url that no longer answers", async () => {
  await using cloudflare = new FakeCloudflare();
  await using app = new FakePoolApp();
  const commands = new FakeCommands(cloudflare);
  cloudflare.addOwnedWorker("test-workers");
  cloudflare.addContainer("test-workers");
  const store = new Store();
  const ctx = store.context(GLOBALS);
  await ctx.writeResource(
    "deployment",
    "deployment",
    deploymentRecord(app.url),
  );
  await withOutside(deploymentOutside(commands, cloudflare), async () => {
    const first = await call.delete({}, ctx);
    assertEquals(first.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deleted");
    assertEquals(cloudflare.workers.has("test-workers"), false);
    const before = commands.commands.length;
    const deleteCount = cloudflare.called("DELETE").length;
    const second = await call.delete({}, ctx);
    assertEquals(second.dataHandles.map(({ name }) => name), ["deployment"]);
    // The deleted app's address answers nothing now.
    const gone = store.context({ ...GLOBALS, url: "http://127.0.0.1:9" });
    const third = await call.delete({}, gone);
    assertEquals(third.dataHandles.map(({ name }) => name), ["deployment"]);
    assertEquals(store.latest("deployment")?.status, "deleted");
    assertEquals(commands.commands.length, before);
    assertEquals(cloudflare.called("DELETE").length, deleteCount);
    assert(store.logs.some((line) => line.includes("There is no app")));
  });
});

Deno.test("a listed image that delete says is missing counts as deleted, and other errors fail", async (t) => {
  const ownImage = "test-workers-workercontainer-worker";
  for (const message of ["404 Not Found", "image not found"]) {
    await t.step(message, async () => {
      await using cloudflare = new FakeCloudflare();
      cloudflare.addOwnedWorker("test-workers");
      cloudflare.addContainer("test-workers");
      const commands = new FakeCommands(cloudflare);
      commands.addImage(ownImage, "tag1", "sha256:gone");
      commands.imageFaults.push({ message, gone: true });
      const store = new Store();
      const ctx = store.context({
        ...GLOBALS,
        url: "https://app.example.com",
      });
      await withOutside(deploymentOutside(commands, cloudflare), async () => {
        const result = await call.delete({ force: true }, ctx);
        assertEquals(result.dataHandles, []);
      });
      assertEquals(cloudflare.workers.has("test-workers"), false);
      assert(store.logs.some((line) => line.includes("Deleted the image")));
      assert(store.logs.some((line) => line.includes("Deleted the Worker")));
    });
  }
  await t.step("other errors fail", async () => {
    await using cloudflare = new FakeCloudflare();
    cloudflare.addOwnedWorker("test-workers");
    cloudflare.addContainer("test-workers");
    const commands = new FakeCommands(cloudflare);
    commands.addImage(ownImage, "tag1", "sha256:gone");
    commands.imageFaults.push({ message: "permission denied" });
    const store = new Store();
    const ctx = store.context({
      ...GLOBALS,
      url: "https://app.example.com",
    });
    await withOutside(deploymentOutside(commands, cloudflare), async () => {
      await assertRejects(
        () => call.delete({ force: true }, ctx),
        CommandError,
        "permission denied",
      );
    });
    assertEquals(cloudflare.workers.has("test-workers"), true);
    assertEquals(commands.deletedImages, []);
    assert(store.logs.every((line) => !line.includes("Deleted the Worker")));
  });
});

Deno.test("launch records the launch and sends fresh tokens only to the app", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
    serveHeaders: {
      "CF-Access-Client-Id": "client-id",
      "CF-Access-Client-Secret": "canary-header-secret",
    },
  });
  const result = await asServe(undefined, () =>
    call.launch({
      name: "nightly",
      maxDispatches: 3,
      labels: { pool: "a" },
    }, ctx));
  assertEquals(result.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  const record = store.latest("launch-nightly")!;
  behavior.resources.launch.schema.parse(record);
  const launchId = record.launchId as string;
  assert(/^l[0-9a-f]{20}$/.test(launchId));
  assertEquals(record.status, "running");
  assertEquals(record.url, app.url);
  assertEquals(record.labels, { pool: "a", launch: "nightly" });
  assertEquals(record.swampVersion, app.info.swampVersion);
  assertEquals(record.codexVersion, app.info.codexVersion);
  assertEquals(record.claudeVersion, app.info.claudeVersion);
  assertEquals(record.workers, [{ id: `${launchId}-1`, state: "running" }]);

  const body = app.requests.get(launchId)!;
  assertEquals(body.spec, {
    name: "nightly",
    serveUrl: SERVE_URL,
    instance: "standard-1",
    maxDispatches: 3,
    idleTimeoutMs: 300_000,
    lifetimeMs: 3_600_000,
  });
  assertEquals(
    body.serveHeaders,
    "CF-Access-Client-Id: client-id\nCF-Access-Client-Secret: canary-header-secret",
  );
  const workers = body.workers as {
    id: string;
    workerToken: string;
    serverToken: string;
  }[];
  assertEquals(workers.length, 1);
  assertEquals(workers[0].id, `${launchId}-1`);
  assert(workers[0].workerToken.startsWith(`${launchId}-1.`));
  assert(workers[0].serverToken.startsWith(`${launchId}-1-server.`));
  const mints = store.modelCalls.filter(({ method }) => method === "mint");
  assertEquals(mints.length, 2);
  assertEquals(mints[0].modelType, "swamp/enrollment-token");
  assertEquals(mints[0].name, `${launchId}-1`);
  assertEquals(mints[0].arguments, {
    durationMs: 3_660_000,
    vaultName: "default",
    maxEnrollments: 1,
    labels: { pool: "a", launch: "nightly" },
  });
  assertEquals(mints[1].modelType, "swamp/server-token");
  assertEquals(mints[1].name, `${launchId}-1-server`);
  assertEquals(mints[1].arguments, {
    durationMs: 3_660_000,
    vaultName: "default",
    principalId: `worker:${launchId}-1`,
    principalEmail: `worker:${launchId}-1`,
  });

  const secrets = workers.flatMap(({ workerToken, serverToken }) => [
    workerToken.slice(workerToken.indexOf(".") + 1),
    serverToken.slice(serverToken.indexOf(".") + 1),
  ]);
  const visible = [
    JSON.stringify(store.writes),
    store.logs.join("\n"),
    JSON.stringify(store.modelCalls),
  ].join("\n");
  for (const secret of [...secrets, "canary-header-secret"]) {
    assertEquals(visible.includes(secret), false);
  }

  const again = await asServe(undefined, () =>
    call.launch({
      name: "nightly",
      maxDispatches: 3,
      labels: { pool: "a" },
    }, ctx));
  assertEquals(again.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  assertEquals(app.count("PUT"), 1);
  assertEquals(
    store.modelCalls.filter(({ method }) => method === "mint").length,
    2,
  );
  assertEquals(store.latest("launch-nightly")?.launchId, launchId);
  assert(store.logs.some((line) => line.includes("is already running")));
  await assertRejects(
    () =>
      asServe(
        undefined,
        () => call.launch({ name: "nightly", maxDispatches: 4 }, ctx),
      ),
    PoolError,
    "other settings",
  );
  assertEquals(app.count("PUT"), 1);
});

Deno.test("a launch refuses a serve that would send its environment or run another version", async (t) => {
  const temp = await Deno.makeTempDir();
  try {
    await t.step("not inside serve", async () => {
      await using app = new FakePoolApp();
      const store = new Store();
      store.query = () => app.workerRecords();
      const ctx = store.context({ url: app.url }, { repoDir: temp });
      await assertRejects(
        () =>
          asServe(
            { version: null },
            () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
          ),
        ServeConfigError,
        "has to run inside swamp serve",
      );
      assertEquals(app.calls, []);
      assertEquals(store.modelCalls, []);
    });
    await t.step("serve would send its environment", async () => {
      await using app = new FakePoolApp();
      const store = new Store();
      store.query = () => app.workerRecords();
      const ctx = store.context({ url: app.url }, { repoDir: temp });
      await assertRejects(
        () =>
          asServe(
            { allow: null },
            () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
          ),
        ServeConfigError,
        "dispatch-env-allow: []",
      );
      await assertRejects(
        () =>
          asServe(
            { allow: "SECRET_VAR" },
            () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
          ),
        ServeConfigError,
        "SECRET_VAR",
      );
      assertEquals(app.calls, []);
      assertEquals(store.modelCalls, []);
    });
    await t.step("an empty allow-list in serve.yaml is accepted", async () => {
      const repo = await Deno.makeTempDir();
      try {
        await Deno.mkdir(`${repo}/.swamp`);
        await Deno.writeTextFile(
          `${repo}/.swamp/serve.yaml`,
          "dispatch-env-allow: []\n",
        );
        await using app = new FakePoolApp();
        const store = new Store();
        store.query = () => app.workerRecords();
        const ctx = store.context({ url: app.url }, { repoDir: repo });
        const result = await asServe(
          { allow: null },
          () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
        );
        assertEquals(
          result.dataHandles.map(({ name }) => name),
          ["launch-nightly"],
        );
      } finally {
        await Deno.remove(repo, { recursive: true });
      }
    });
    await t.step("the image has another swamp version", async () => {
      await using app = new FakePoolApp({
        info: { swampVersion: "9.9.9" },
      });
      const store = new Store();
      store.query = () => app.workerRecords();
      const ctx = store.context({ url: app.url }, { repoDir: temp });
      await assertRejects(
        () =>
          asServe(
            undefined,
            () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
          ),
        ServeConfigError,
        "They must be the same: run deploy.",
      );
      assertEquals(store.modelCalls, []);
      assertEquals(app.count("PUT"), 0);
    });
    await t.step("a worker reports another swamp version", async () => {
      await using app = new FakePoolApp();
      app.workerVersion = "9.9.9";
      const store = new Store();
      store.query = () => app.workerRecords();
      const ctx = store.context({ url: app.url }, { repoDir: temp });
      await assertRejects(
        () =>
          asServe(
            undefined,
            () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
          ),
        WorkerFailedError,
        "The worker runs swamp 9.9.9 and serve runs 1.2.3. Run deploy.",
      );
      assertEquals(store.latest("launch-nightly")?.status, "failed");
      assertEquals(
        [...app.launches.values()].every((launch) => launch.over),
        true,
      );
      assertEquals(
        [...store.vault.keys()].filter((key) => key.includes("token-")),
        [],
      );
    });
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("a launch with no record picks up the launch a killed process started", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  const rollback = store.beforeKill();
  await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  const firstId = store.latest("launch-nightly")!.launchId as string;
  rollback();
  assertEquals(store.writes, []);
  const result = await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  assertEquals(result.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  assertEquals(app.count("PUT"), 1);
  assertEquals(
    store.modelCalls.filter(({ method }) => method === "mint").length,
    2,
  );
  assertEquals(store.latest("launch-nightly")?.launchId, firstId);
  assertEquals(store.latest("launch-nightly")?.status, "running");
  assert(store.logs.some((line) => line.includes("Picking up")));
});

Deno.test("a launch after a killed launch clears the old launch and its tokens", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  const rollback = store.beforeKill();
  await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  const firstId = store.latest("launch-nightly")!.launchId as string;
  const firstSecrets = store.secrets();
  rollback();
  store.forgetTokens();
  app.endWorker(firstId, 0, { reason: "finished" });

  const result = await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  assertEquals(result.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  const record = store.latest("launch-nightly")!;
  const secondId = record.launchId as string;
  assertNotEquals(secondId, firstId);
  assertEquals(record.status, "running");
  assertEquals(record.workers, [{ id: `${secondId}-1`, state: "running" }]);
  assertEquals(app.launches.get(firstId)?.over, true);
  assertEquals(app.launches.get(secondId)?.over, false);
  const revokes = store.modelCalls
    .filter(({ method }) => method === "revoke")
    .map(({ name, definition }) => name ?? definition);
  assert(revokes.includes(`${firstId}-1`));
  assert(revokes.includes(`${firstId}-1-server`));
  const statuses = store.writes
    .filter(({ spec }) => spec === "launch")
    .map(({ data }) => [data.name, data.launchId, data.status]);
  assert(
    statuses.some(([name, id, status]) =>
      name === "nightly" && id === firstId && status === "failed"
    ),
  );
  assert(
    statuses.some(([name, id, status]) =>
      name === "nightly" && id === secondId && status === "running"
    ),
  );
  const visible = JSON.stringify(store.writes) + store.logs.join("\n");
  for (const secret of firstSecrets) {
    assertEquals(visible.includes(secret), false);
  }
  assert(store.logs.some((line) => line.includes("Picking up")));
});

Deno.test("stop records the stopped launch, removes its tokens, and repeating it is fine", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  const launchId = store.latest("launch-nightly")!.launchId as string;
  const body = app.requests.get(launchId)!;
  const workers = body.workers as {
    workerToken: string;
    serverToken: string;
  }[];
  const secrets = workers.flatMap(({ workerToken, serverToken }) => [
    workerToken.slice(workerToken.indexOf(".") + 1),
    serverToken.slice(serverToken.indexOf(".") + 1),
  ]);
  const beforeStop = store.modelCalls.length;

  const result = await call.stop({ name: "nightly", graceMs: 100 }, ctx);
  assertEquals(result.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  const record = store.latest("launch-nightly")!;
  assertEquals(record.status, "stopped");
  assertEquals(record.launchId, launchId);
  assertEquals(app.launches.get(launchId)?.over, true);
  assert(
    app.calls.some((call) =>
      call.method === "DELETE" &&
      call.path === `/v1/launches/${launchId}?graceMs=100`
    ),
  );
  const revokes = store.modelCalls.slice(beforeStop)
    .filter(({ method }) => method === "revoke")
    .map(({ name, definition }) => name ?? definition);
  assertEquals(
    revokes.sort(),
    [
      `${launchId}-1`,
      `${launchId}-1-server`,
    ].sort(),
  );
  assertEquals(
    [...store.vault.keys()].filter((key) => key.includes("token-")),
    [],
  );
  const visible = JSON.stringify(store.writes) + store.logs.join("\n");
  for (const secret of secrets) {
    assertEquals(visible.includes(secret), false);
  }

  const deleteCount = app.count("DELETE");
  const again = await call.stop({ name: "nightly" }, ctx);
  assertEquals(again.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  assertEquals(store.latest("launch-nightly")?.status, "stopped");
  assertEquals(app.count("DELETE"), deleteCount);
});

Deno.test("stop of a launch whose workers ended by themselves still removes their tokens", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 2 }, ctx),
  );
  const launchId = store.latest("launch-nightly")!.launchId as string;
  const state = app.launches.get(launchId)!;
  state.over = true;
  app.endWorker(launchId, 0, { reason: "expired" });

  const result = await call.stop({ name: "nightly" }, ctx);
  assertEquals(result.dataHandles.map(({ name }) => name), ["launch-nightly"]);
  assertEquals(store.latest("launch-nightly")?.status, "stopped");
  assertEquals(app.count("DELETE"), 0);
  assertEquals(
    [...store.vault.keys()].filter((key) => key.includes("token-")),
    [],
  );
});

Deno.test("stopping a launch that was never started is fine", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  const result = await call.stop({ name: "never" }, ctx);
  assertEquals(result.dataHandles, []);
  assertEquals(app.count("DELETE"), 0);
  assert(store.logs.some((line) => line.includes("There is no launch")));
  assertEquals(
    store.modelCalls.filter(({ method }) => method === "revoke").length,
    20,
  );
  assertEquals(
    store.logLines.filter(({ level }) => level === "warning"),
    [],
  );
});

Deno.test("stop all stops every launch the app runs", async () => {
  await using app = new FakePoolApp();
  const store = new Store();
  store.query = () => app.workerRecords();
  const ctx = store.context({
    url: app.url,
    token: TOKEN,
    serveUrl: SERVE_URL,
  });
  await asServe(
    undefined,
    () => call.launch({ name: "nightly", maxDispatches: 1 }, ctx),
  );
  await asServe(
    undefined,
    () => call.launch({ name: "daily", maxDispatches: 1 }, ctx),
  );
  const result = await call.stop({ all: true }, ctx);
  assertEquals(
    result.dataHandles.map(({ name }) => name).sort(),
    ["launch-daily", "launch-nightly"],
  );
  assertEquals(
    [...app.launches.values()].every((launch) => launch.over),
    true,
  );
  assertEquals(store.latest("launch-nightly")?.status, "stopped");
  assertEquals(store.latest("launch-daily")?.status, "stopped");
  assertEquals(
    [...store.vault.keys()].filter((key) => key.includes("token-")),
    [],
  );
  assert(store.logs.some((line) => line.includes("Stopped 2 launch(es)")));
});

Deno.test("status reports what the fake Cloudflare app has", async () => {
  await using app = new FakePoolApp({
    info: { maxWorkers: 7, ...VERSIONS },
  });
  const store = new Store();
  const now = new Date().toISOString();
  app.launches.set("l1", {
    id: "l1",
    spec: {
      name: "nightly",
      serveUrl: SERVE_URL,
      instance: "standard-1",
      maxDispatches: 2,
      idleTimeoutMs: 300_000,
      lifetimeMs: 3_600_000,
    },
    createdAt: now,
    over: false,
    workers: [{ id: "l1-1", state: "running" }],
  });
  app.launches.set("l2", {
    id: "l2",
    createdAt: now,
    over: true,
    workers: [],
  });
  const ctx = store.context({ url: app.url });
  const result = await call.status({}, ctx);
  assertEquals(result.dataHandles.map(({ name }) => name), ["status"]);
  const record = store.latest("status")!;
  behavior.resources.status.schema.parse(record);
  assertEquals(record.url, app.url);
  assertEquals(record.app, APP);
  assertEquals(record.swampVersion, VERSIONS.swampVersion);
  assertEquals(record.codexVersion, VERSIONS.codexVersion);
  assertEquals(record.claudeVersion, VERSIONS.claudeVersion);
  assertEquals(record.maxWorkers, 7);
  assertEquals(record.activeWorkers, 1);
  assertEquals(record.launches, [...app.launches.values()]);
  assert(
    store.logs.some((line) => line.includes("1 of 7 workers are running")),
  );

  const fallback = new Store();
  const fallbackCtx = fallback.context({});
  await fallbackCtx.writeResource(
    "deployment",
    "deployment",
    deploymentRecord(app.url),
  );
  const fromRecord = await call.status({}, fallbackCtx);
  assertEquals(fromRecord.dataHandles.map(({ name }) => name), ["status"]);
  assertEquals(fallback.latest("status")?.url, app.url);

  const empty = new Store();
  await assertRejects(
    () => call.status({}, empty.context({})),
    PoolError,
    "There is no pool app yet",
  );
});

Deno.test("the Cloudflare client tells missing, owned, and foreign Workers apart and redacts errors", async () => {
  await using cloudflare = new FakeCloudflare();
  const client = new CloudflareClient({
    baseUrl: cloudflare.apiUrl,
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    timeoutMs: 5_000,
    signal: new AbortController().signal,
  });
  assertEquals(await client.ownership("test-workers"), "missing");
  cloudflare.addForeignWorker("test-workers");
  assertEquals(await client.ownership("test-workers"), "foreign");
  cloudflare.addOwnedWorker("test-workers");
  assertEquals(await client.ownership("test-workers"), "ours");
  const ownApp = cloudflare.addContainer("test-workers");
  cloudflare.addContainer("other-workers");
  assertEquals(await client.applications("test-workers"), [
    { id: ownApp, name: "test-workers-workercontainer" },
  ]);
  await client.deleteApplication(ownApp);
  assertEquals(cloudflare.applications.has(ownApp), false);
  await client.deleteWorker("test-workers");
  assertEquals(cloudflare.workers.has("test-workers"), false);

  cloudflare.faults.push(() =>
    Response.json(
      { success: false, errors: [{ message: `bad token ${API_TOKEN}` }] },
      { status: 500 },
    )
  );
  const error = await assertRejects(
    () => client.ownership("test-workers"),
    CloudflareError,
  );
  assert(error.message.includes("[redacted]"));
  assertEquals(error.message.includes(API_TOKEN), false);

  cloudflare.faults.push(() =>
    Response.json(
      { success: false, errors: [{ message: "Authentication error" }] },
      { status: 403 },
    )
  );
  const denied = await assertRejects(
    () => client.ownership("test-workers"),
    CloudflareError,
  );
  assert(denied.message.includes("permissions named in the README"));

  cloudflare.faults.push(() =>
    Response.json({ success: true, result: { bindings: "no" } })
  );
  await assertRejects(
    () => client.ownership("test-workers"),
    CloudflareError,
    "not valid",
  );
});

Deno.test("a program gets only the environment it is given and no shell", async () => {
  const store = new Store();
  const ctx = store.context({});
  Deno.env.set("SWAMP_TEST_OUTSIDE", "must-not-leak");
  try {
    const printed = await run({
      program: "/usr/bin/env",
      args: [],
      env: { ONLY_ONE: "yes", PATH: "/usr/bin:/bin" },
    }, ctx);
    assertEquals(printed.trim().split("\n").sort(), [
      "ONLY_ONE=yes",
      "PATH=/usr/bin:/bin",
    ]);
  } finally {
    Deno.env.delete("SWAMP_TEST_OUTSIDE");
  }
  const echoed = await run({
    program: "/bin/echo",
    args: ["$HOME", "a; echo b"],
    env: {},
  }, ctx);
  assertEquals(echoed, "$HOME a; echo b\n");
  await assertRejects(
    () =>
      run({
        program: "echo hi; echo pwned",
        args: [],
        env: {},
      }, ctx),
    CommandError,
    "not installed",
  );
});

Deno.test("a failing program reports its output with secrets redacted", async () => {
  const store = new Store();
  const ctx = store.context({});
  const secret = "canary-secret-value-123";
  const error = await assertRejects(
    () =>
      run({
        program: "/bin/sh",
        args: [
          "-c",
          `echo visible; echo ${secret} >&2; echo ok; exit 3`,
        ],
        env: {},
        secrets: [secret],
        log: true,
      }, ctx),
    CommandError,
    "failed with exit code 3",
  );
  assert(error.message.includes("[redacted]"));
  assertEquals(error.message.includes(secret), false);
  assert(error.message.includes("visible"));
  const logged = store.logs.join("\n");
  assert(logged.includes("[redacted]"));
  assertEquals(logged.includes(secret), false);
  assert(logged.includes("visible"));
  assert(logged.includes("ok"));

  store.logs.length = 0;
  const out = await run({
    program: "/bin/sh",
    args: ["-c", `echo ${secret}`],
    env: {},
    secrets: [secret],
    log: true,
  }, ctx);
  assertEquals(out, `${secret}\n`);
  const successLogs = store.logs.join("\n");
  assert(successLogs.includes("[redacted]"));
  assertEquals(successLogs.includes(secret), false);
});

function processAlive(pid: number): boolean {
  try {
    Deno.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Deno.errors.NotFound);
  }
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readPid(path: string): Promise<number> {
  const deadline = performance.now() + 3_000;
  while (true) {
    try {
      const text = (await Deno.readTextFile(path)).trim();
      if (text) return Number(text);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (performance.now() > deadline) throw new Error(`no pid in ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

Deno.test("canceling a run ends the program and everything it started", async () => {
  const dir = await Deno.makeTempDir();
  let group = 0;
  try {
    const store = new Store();
    const controller = new AbortController();
    const ctx = store.context({}, { signal: controller.signal });
    const script =
      `echo $$ > ${dir}/sh; sleep 30 & echo $! > ${dir}/bg1; sleep 30 & echo $! > ${dir}/bg2; wait`;
    const running = run({
      program: "/bin/sh",
      args: ["-c", script],
      env: {},
    }, ctx);
    const [sh, bg1, bg2] = await Promise.all([
      readPid(`${dir}/sh`),
      readPid(`${dir}/bg1`),
      readPid(`${dir}/bg2`),
    ]);
    group = sh;
    controller.abort(new Error("canceled"));
    const error = await assertRejects(() => running, Error, "canceled");
    assertEquals(error.message, "canceled");
    await waitFor(() =>
      !processAlive(-sh) && !processAlive(bg1) && !processAlive(bg2)
    );
    assertEquals(processAlive(-sh), false);
    assertEquals(processAlive(bg1), false);
    assertEquals(processAlive(bg2), false);
  } finally {
    if (group) {
      try {
        Deno.kill(-group, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a canceled run starts nothing", async () => {
  const store = new Store();
  const controller = new AbortController();
  const ctx = store.context({}, { signal: controller.signal });
  controller.abort(new Error("before start"));
  await assertRejects(
    () =>
      run({
        program: "/bin/sh",
        args: ["-c", "echo ran"],
        env: {},
      }, ctx),
    Error,
    "before start",
  );
  assertEquals(store.logs, []);
});
