// SPDX-License-Identifier: MIT
/** Tests of the deployment behavior, with Cloudflare and Wrangler faked. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import type { z } from "npm:zod@4";
import { imageRepositories, MARKER } from "./_lib/app_files.ts";
import {
  ACCOUNT_ID,
  API_TOKEN,
  FakeCloudflare,
} from "../../scripts/cloudflare_api.ts";
import {
  Deployment,
  type DeploymentContext,
  type DeploymentGlobals,
} from "./_lib/deployments.ts";
import { CloudflareAgentsError } from "./_lib/errors.ts";
import { runCommand } from "./_lib/process.ts";
import { type JsonRecord, PROTOCOL_VERSION } from "./_lib/schemas.ts";
import { appReply, FakeApp, TOKEN } from "./_lib/test_support.ts";
import type { Command } from "./_lib/process.ts";
import {
  type Cloudflare,
  type ContainerApplication,
  type DeployedWorker,
  Wrangler,
} from "./_lib/wrangler.ts";
import { behavior } from "./deployment.ts";

const root = new URL("../..", import.meta.url).pathname;

/**
 * An account with Workers, their containers, and a registry, as Wrangler leaves
 * them, and the folders it was deployed from.
 */
class FakeAccount implements Cloudflare {
  readonly workers = new Map<string, DeployedWorker>();
  readonly applications = new Map<string, ContainerApplication>();
  /** Tags of each repository, with their digests. */
  readonly registry = new Map<string, Map<string, string>>();
  readonly secrets: Record<string, string>[] = [];
  /** Names of each Worker's secrets, which a deploy keeps, as Wrangler's does. */
  readonly secretsOn = new Map<string, Set<string>>();
  /** Secrets whose delete fails once, without deleting them. */
  readonly stuck = new Set<string>();
  readonly configs: JsonRecord[] = [];
  readonly dirs: string[] = [];
  /** Every call that changes something, in order. */
  readonly changes: string[] = [];
  urls: string[] = [];
  /** Whether a delete does what it says. */
  deletes = true;
  docker = true;
  /** The digest of the next image, the same as before if it did not change. */
  digest = "sha256:first";
  /** Image tags that fail to delete once. */
  readonly failing = new Set<string>();
  /** An app that answers with each new version, as soon as it is deployed. */
  follow?: FakeApp;
  #versions = 0;

  connect = (dir: string): Promise<Cloudflare> => {
    this.dirs.push(dir);
    return Promise.resolve(this);
  };

  find(name: string): Promise<DeployedWorker | undefined> {
    return Promise.resolve(this.workers.get(name));
  }

  async deploy(secrets: Record<string, string>) {
    const text = await Deno.readTextFile(`${this.dirs.at(-1)}/wrangler.json`);
    const config = JSON.parse(text);
    const versionId = `version-${++this.#versions}`;
    this.configs.push(config);
    this.secrets.push(secrets);
    this.changes.push(`deploy ${config.name}`);
    const namespaces = { ...this.workers.get(config.name)?.namespaces };
    const exported = config.exports as Record<string, JsonRecord>;
    for (const [name, { type }] of Object.entries(exported)) {
      if (type === "durable-object") {
        namespaces[name] ??= crypto.randomUUID().replaceAll("-", "");
      }
    }
    // One image for all of them, named after the first, as Wrangler does.
    const containers = config.containers ?? [];
    for (const { name, class_name } of containers) {
      const id = namespaces[class_name];
      if (!this.applications.has(id)) {
        this.applications.set(id, {
          id,
          name,
          activeInstances: 0,
          namespaceId: id,
        });
      }
    }
    if (containers.length) {
      const first = `${config.name}-${containers[0].class_name}-agent`
        .toLowerCase();
      const tags = this.registry.get(first) ?? new Map();
      tags.set(`wrangler-${this.#versions}`, this.digest);
      this.registry.set(first, tags);
    }
    this.workers.set(config.name, {
      versionId,
      deployedAt: new Date().toISOString(),
      vars: config.vars,
      namespaces,
    });
    const names = this.secretsOn.get(config.name) ?? new Set();
    for (const name of Object.keys(secrets)) names.add(name);
    this.secretsOn.set(config.name, names);
    this.#live(versionId);
    return { versionId, urls: this.urls };
  }

  /** A new version is live, and the app answers with it. */
  #live(versionId: string): void {
    if (this.follow) {
      this.follow.info = { ...this.follow.info, version: versionId };
    }
  }

  remove(name: string): Promise<void> {
    this.changes.push(`delete ${name}`);
    // The applications stay, as with `wrangler delete`.
    if (this.deletes) {
      this.workers.delete(name);
      this.secretsOn.delete(name);
    }
    return Promise.resolve();
  }

  secretNames(name: string): Promise<string[]> {
    const names = this.secretsOn.get(name);
    if (!names) return Promise.reject(new Error(`${name} not found`));
    return Promise.resolve([...names]);
  }

  /** A version without the secret, deployed at once, as Cloudflare does. */
  removeSecret(name: string, secret: string): Promise<void> {
    this.changes.push(`delete secret ${secret}`);
    const worker = this.workers.get(name);
    const names = this.secretsOn.get(name);
    if (!worker || !names?.has(secret)) {
      return Promise.reject(new Error(`${secret}: 404 Not Found`));
    }
    if (this.stuck.delete(secret)) {
      return Promise.reject(new Error(`${secret}: 500`));
    }
    names.delete(secret);
    worker.versionId = `version-${++this.#versions}`;
    this.#live(worker.versionId);
    return Promise.resolve();
  }

  checkDocker(): Promise<void> {
    if (this.docker) return Promise.resolve();
    return Promise.reject(new CloudflareAgentsError("Docker is not running."));
  }

  application(id: string): Promise<ContainerApplication | undefined> {
    return Promise.resolve(this.applications.get(id));
  }

  removeApplication(id: string): Promise<void> {
    this.changes.push(`delete application ${this.applications.get(id)?.name}`);
    if (this.deletes) this.applications.delete(id);
    return Promise.resolve();
  }

  listApplications(): Promise<ContainerApplication[]> {
    return Promise.resolve([...this.applications.values()]);
  }

  imageTags(repository: string): Promise<string[]> {
    return Promise.resolve([...this.registry.get(repository)?.keys() ?? []]);
  }

  /** Deleting a tag deletes its image, and every other tag of it. */
  removeImage(repository: string, tag: string): Promise<void> {
    this.changes.push(`delete image ${repository}:${tag}`);
    const tags = this.registry.get(repository);
    const digest = tags?.get(tag);
    if (!tags || !digest) {
      return Promise.reject(new Error(`${repository}:${tag}: 404 Not Found`));
    }
    if (this.failing.delete(tag)) {
      return Promise.reject(new Error(`${repository}:${tag}: 500`));
    }
    for (const [each, other] of tags) {
      if (other === digest) tags.delete(each);
    }
    return Promise.resolve();
  }

  /** Image tags of every repository. */
  get images(): string[] {
    return [...this.registry].flatMap(([repository, tags]) =>
      [...tags.keys()].map((tag) => `${repository}:${tag}`)
    );
  }
}

/** A behavior's context, and everything it stored. */
function contextOf(
  globals: Partial<DeploymentGlobals> = {},
  id = "definition-1",
  stored: JsonRecord[] = [],
): DeploymentContext & { stored: JsonRecord[]; logs: string[] } {
  const logs: string[] = [];
  const log = (message: string) => void logs.push(message);
  return {
    globalArgs: behavior.globalArguments.parse({
      agentToken: TOKEN,
      ...globals,
    }),
    definition: { id, name: "app" },
    signal: new AbortController().signal,
    logger: { info: log, warning: log },
    logs,
    stored,
    extensionFile: (path) => root + path,
    writeResource: (_spec, name, data) => {
      const { schema } = behavior.resources.deployment;
      stored.push(JSON.parse(JSON.stringify(schema.parse(data))));
      return Promise.resolve({ name, version: stored.length });
    },
    readModelData: () =>
      Promise.resolve(stored.slice(-1).map((attributes) => ({ attributes }))),
  };
}

const { deploy } = behavior.methods;
const args = (given: z.input<typeof deploy.arguments> = {}) =>
  deploy.arguments.parse(given) as {
    takeOver: boolean;
    readyTimeoutMs: number;
  };
const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

Deno.test("deploy uploads the app with its token and records its address", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf({ piModel: "@cf/other/model" });

  await new Deployment(ctx, account.connect).deploy(args());

  const record = ctx.stored.at(-1)!;
  assertEquals(record.status, "deployed");
  assertEquals(record.url, app.url);
  assertEquals(record.versionId, "version-1");
  assertEquals(record.protocol, PROTOCOL_VERSION);
  assertEquals(record.providers, { pi: { defaultModel: "@cf/fake/model" } });
  assertEquals(record.ready, true);
  assertEquals(record.problem, undefined);

  const [config] = account.configs;
  const vars = config.vars as JsonRecord;
  assertEquals(config.name, "swamp-agents");
  assertEquals(vars.PI_MODEL, "@cf/other/model");
  assertEquals(vars[MARKER], "@josh/cloudflare-agents:definition-1");
  assertEquals(account.secrets, [{ AGENT_TOKEN: TOKEN }]);
  assert(!JSON.stringify(account.configs).includes(TOKEN));
  assert(!JSON.stringify(ctx.stored).includes(TOKEN));
  assertEquals(await exists(account.dirs[0]), false, "the folder is gone");
});

Deno.test("deploy can be repeated", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  const deployment = new Deployment(ctx, account.connect);
  await deployment.deploy(args());
  app.info = { ...app.info, version: "version-2" };
  await deployment.deploy(args());
  assertEquals(ctx.stored.at(-1)!.versionId, "version-2");
  assertEquals(account.workers.size, 1);
});

Deno.test("deploy leaves a Worker alone that this behavior did not make", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const other = {
    versionId: "theirs",
    deployedAt: "",
    vars: {},
    namespaces: {},
  };
  account.workers.set("swamp-agents", other);
  const ctx = contextOf();
  await assertRejects(
    () => new Deployment(ctx, account.connect).deploy(args()),
    CloudflareAgentsError,
    "did not make",
  );
  assertEquals(account.workers.get("swamp-agents"), other);

  // Another behavior of this extension is somebody else too.
  other.vars = { [MARKER]: "@josh/cloudflare-agents:definition-2" };
  await assertRejects(
    () => new Deployment(ctx, account.connect).deploy(args()),
    CloudflareAgentsError,
    "did not make",
  );

  await new Deployment(ctx, account.connect).deploy(args({ takeOver: true }));
  assertEquals(ctx.stored.at(-1)!.ready, true);
});

Deno.test("deploy waits for the new version, and says what is wrong if it never answers", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  const deployment = new Deployment(ctx, account.connect);

  // The address is new, then the old version answers, then the new one does.
  app.info = { ...app.info, version: "version-0" };
  app.faults.push(() => new Response("not yet", { status: 404 }));
  app.faults.push(() => {
    app.info = { ...app.info, version: "version-1" };
    return appReply({ ...app.info, version: "version-0" });
  });
  await deployment.deploy(args());
  assertEquals(app.calls.length, 3);

  app.faults.push(() => appReply(app.info, 200, 99));
  await assertRejects(
    () => deployment.deploy({ takeOver: false, readyTimeoutMs: 0 }),
    CloudflareAgentsError,
    "protocol 99",
  );
  const record = ctx.stored.at(-1)!;
  assertEquals(record.status, "deployed");
  assertEquals(record.ready, false);
  assertStringIncludes(String(record.problem), "protocol 99");
});

Deno.test("a folder that a killed process left behind is removed", async () => {
  const { pid, status } = new Deno.Command("true").spawn();
  await status;
  const left = await Deno.makeTempDir({
    prefix: `cloudflare-agents-deploy-${pid}-`,
  });
  const used = await Deno.makeTempDir({
    prefix: `cloudflare-agents-deploy-${Deno.ppid}-`,
  });
  await new Deployment(contextOf(), new FakeAccount().connect).status();
  assertEquals(await exists(left), false);
  assertEquals(await exists(used), true, "its process still runs");
  await Deno.remove(used);
});

Deno.test("status reports what Cloudflare has and whether the app answers", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  const deployment = new Deployment(ctx, account.connect);
  await deployment.status();
  assertEquals(ctx.stored.at(-1)!.status, "missing");

  await deployment.deploy(args());
  await deployment.status();
  assertEquals(ctx.stored.at(-1)!.ready, true);
  assertEquals(ctx.stored.at(-1)!.url, app.url);

  const wrongToken = contextOf(
    { agentToken: "another-token-123456" },
    "definition-1",
    ctx.stored,
  );
  await new Deployment(wrongToken, account.connect).status();
  assertEquals(ctx.stored.at(-1)!.ready, false);
  assertStringIncludes(String(ctx.stored.at(-1)!.problem), "refused the token");

  const stranger = contextOf({ url: app.url }, "definition-2");
  const calls = app.calls.length;
  await new Deployment(stranger, account.connect).status();
  assertEquals(stranger.stored.at(-1)!.status, "foreign");
  assertEquals(app.calls.length, calls, "its token goes to no one else's app");
});

Deno.test("delete asks first, deletes only its own Worker, and checks that it is gone", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  const deployment = new Deployment(ctx, account.connect);
  await deployment.deploy(args());

  await assertRejects(
    () => deployment.delete({ deleteConversations: false }),
    CloudflareAgentsError,
    "deletes every conversation",
  );
  await assertRejects(
    () =>
      new Deployment(contextOf({}, "definition-2"), account.connect)
        .delete({ deleteConversations: true }),
    CloudflareAgentsError,
    "did not make",
  );
  account.deletes = false;
  await assertRejects(
    () => deployment.delete({ deleteConversations: true }),
    CloudflareAgentsError,
    "still has swamp-agents",
  );
  assertEquals(ctx.stored.at(-1)!.status, "deployed");
  account.deletes = true;
  await deployment.delete({ deleteConversations: true });
  assertEquals(account.workers.size, 0);
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
  assertEquals(ctx.stored.at(-1)!.url, undefined);
  // Nothing is left to delete, which is what was asked for.
  await deployment.delete({ deleteConversations: true });
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
});

/** Keys that no record, log, file, or Wrangler argument may have. */
const ANTHROPIC = `anthropic-${crypto.randomUUID()}`;
const OPENAI = `openai-${crypto.randomUUID()}`;
const GATEWAY = `gateway-${crypto.randomUUID()}`;
const BOTH = {
  containers: "claude,codex",
  anthropicApiKey: ANTHROPIC,
  openaiApiKey: OPENAI,
} as const;

const containerNamesOf = (config: JsonRecord) =>
  ((config.containers ?? []) as JsonRecord[]).map(({ name }) => name);
const exportsOf = (config: JsonRecord) => config.exports as JsonRecord;

Deno.test("deploy gives Claude Code and Codex their containers, and their keys only as secrets", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf({
    ...BOTH,
    containerSize: "standard-2",
    claudeModel: "claude-other",
    openaiBaseUrl: "https://gateway.example.com/openai",
  });

  await new Deployment(ctx, account.connect).deploy(args());

  const [config] = account.configs;
  const vars = config.vars as JsonRecord;
  assertEquals(containerNamesOf(config), [
    "swamp-agents-claude",
    "swamp-agents-codex",
  ]);
  assertEquals(exportsOf(config).ClaudeAgent, {
    type: "durable-object",
    storage: "sqlite",
    container: "swamp-agents-claude",
  });
  assertEquals(vars.CONTAINER_PROVIDERS, "claude,codex");
  assertEquals(vars.CONTAINER_SIZE, "standard-2");
  assertEquals(vars.CONTAINER_INTERNET, "false");
  assertEquals(vars.CLAUDE_MODEL, "claude-other");
  assertEquals(vars.OPENAI_BASE_URL, "https://gateway.example.com/openai");
  assertEquals(vars.ANTHROPIC_BASE_URL, undefined);
  assertEquals(config.secrets, {
    required: ["AGENT_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
  });
  assertEquals(account.secrets, [{
    AGENT_TOKEN: TOKEN,
    ANTHROPIC_API_KEY: ANTHROPIC,
    OPENAI_API_KEY: OPENAI,
  }]);
  const record = ctx.stored.at(-1)!;
  assertEquals(
    (record.containers as JsonRecord[]).map(({ agent, name }) => [agent, name]),
    [["claude", "swamp-agents-claude"], ["codex", "swamp-agents-codex"]],
  );
  const seen = JSON.stringify([account.configs, ctx.stored, ctx.logs]);
  for (const secret of [TOKEN, ANTHROPIC, OPENAI]) {
    assert(!seen.includes(secret), "a key is in a file, record, or log");
  }
  assertEquals(await exists(account.dirs[0]), false, "the folder is gone");
});

Deno.test("deploy refuses settings with which an agent cannot reach its model, before anything", async () => {
  const account = new FakeAccount();
  const refused = async (globals: Partial<DeploymentGlobals>, text: string) => {
    await assertRejects(
      () => new Deployment(contextOf(globals), account.connect).deploy(args()),
      CloudflareAgentsError,
      text,
    );
  };
  await refused({ containers: "claude" }, "Claude Code needs anthropicApiKey");
  await refused(
    { containers: "codex", openaiBaseUrl: "https://gateway.example.com" },
    "or openaiBaseUrl with aiGatewayToken",
  );
  await refused(
    { ...BOTH, aiGatewayToken: GATEWAY },
    "aiGatewayToken goes only to a base URL",
  );
  assertEquals(account.dirs, [], "it did not even prepare the app");
  assertThrows(
    () =>
      behavior.globalArguments.parse({
        agentToken: TOKEN,
        anthropicBaseUrl: "http://gateway.example.com",
      }),
    Error,
    "https URL",
  );

  // A gateway that holds the keys needs none here.
  await using app = new FakeApp();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf({
    containers: "claude",
    anthropicBaseUrl: "https://gateway.example.com/anthropic",
    aiGatewayToken: GATEWAY,
    // Not for this agent, so not sent.
    openaiApiKey: OPENAI,
  });
  await new Deployment(ctx, account.connect).deploy(args());
  assertEquals(account.secrets.at(-1), {
    AGENT_TOKEN: TOKEN,
    AI_GATEWAY_TOKEN: GATEWAY,
  });
  assertEquals(containerNamesOf(account.configs.at(-1)!), [
    "swamp-agents-claude",
  ]);
});

Deno.test("deploy says so before anything if Docker cannot build the image", async () => {
  const account = new FakeAccount();
  account.docker = false;
  await assertRejects(
    () => new Deployment(contextOf(BOTH), account.connect).deploy(args()),
    CloudflareAgentsError,
    "Docker",
  );
  assertEquals(account.changes, []);
  // Without containers, it needs no Docker.
  await using app = new FakeApp();
  account.urls = [app.url];
  account.follow = app;
  await new Deployment(contextOf(), account.connect).deploy(args());
  assertEquals(account.changes, ["deploy swamp-agents"]);
});

Deno.test("deploy turns containers off only when told, and keeps the conversations", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const both = contextOf(BOTH);
  await new Deployment(both, account.connect).deploy(args());
  assertEquals(account.applications.size, 2);

  const claude = contextOf(
    { ...BOTH, containers: "claude" },
    "definition-1",
    both.stored,
  );
  const deployment = new Deployment(claude, account.connect);
  const changes = account.changes.length;
  await assertRejects(
    () => deployment.deploy(args()),
    CloudflareAgentsError,
    "runs Codex in containers, which this deploy would turn off. Their containers would be deleted at once",
  );
  assertEquals(account.changes.length, changes, "nothing was changed");

  await deployment.deploy(args({ dropContainers: true }));
  const config = account.configs.at(-1)!;
  assertEquals(containerNamesOf(config), ["swamp-agents-claude"]);
  assertEquals(
    exportsOf(config).CodexAgent,
    { type: "durable-object", storage: "sqlite" },
    "the class stays, with its conversations",
  );
  assertEquals((config.vars as JsonRecord).CONTAINER_PROVIDERS, "claude");
  assertEquals(account.changes.slice(changes), [
    "deploy swamp-agents",
    "delete application swamp-agents-codex",
    // Codex is off, so its key goes too.
    "delete secret OPENAI_API_KEY",
  ]);
  assertEquals(
    [...account.applications.values()].map(({ name }) => name),
    ["swamp-agents-claude"],
  );
  assertEquals(
    (both.stored.at(-1)!.containers as JsonRecord[]).map(({ agent }) => agent),
    ["claude"],
  );

  const none = contextOf({}, "definition-1", both.stored);
  await assertRejects(
    () => new Deployment(none, account.connect).deploy(args()),
    CloudflareAgentsError,
    "runs Claude Code in containers",
  );
  await new Deployment(none, account.connect)
    .deploy(args({ dropContainers: true }));
  const last = account.configs.at(-1)!;
  assertEquals(last.containers, undefined);
  assertEquals(Object.keys(exportsOf(last)), [
    "PiAgent",
    "ClaudeAgent",
    "CodexAgent",
  ]);
  assertEquals((last.vars as JsonRecord).CONTAINER_PROVIDERS, undefined);
  assertEquals(account.applications.size, 0);
  assertEquals(account.secrets.at(-1), { AGENT_TOKEN: TOKEN });
  assertEquals([...account.secretsOn.get("swamp-agents")!], ["AGENT_TOKEN"]);
});

Deno.test("deploy removes the keys it no longer sets once the new version is live, and no other secret", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const codex = contextOf({ containers: "codex", openaiApiKey: OPENAI });
  await new Deployment(codex, account.connect).deploy(args());
  const secrets = account.secretsOn.get("swamp-agents")!;
  assertEquals([...secrets], ["AGENT_TOKEN", "OPENAI_API_KEY"]);
  // Somebody put one of their own, which is never touched.
  secrets.add("THEIR_OWN_SECRET");

  // From a key of its own to an AI Gateway's.
  const gateway = contextOf(
    {
      containers: "codex",
      openaiBaseUrl: "https://gateway.example.com/openai",
      aiGatewayToken: GATEWAY,
    },
    "definition-1",
    codex.stored,
  );
  const deployment = new Deployment(gateway, account.connect);
  const before = account.changes.length;
  account.stuck.add("OPENAI_API_KEY");
  await assertRejects(() => deployment.deploy(args()), Error, "500");
  assertEquals(
    account.changes.slice(before),
    ["deploy swamp-agents", "delete secret OPENAI_API_KEY"],
    "the version that does without it went first",
  );
  assert(secrets.has("OPENAI_API_KEY"));

  // Done again, it finishes.
  await deployment.deploy(args());
  assertEquals(account.changes.slice(-2), [
    "deploy swamp-agents",
    "delete secret OPENAI_API_KEY",
  ]);
  assertEquals([...secrets].toSorted(), [
    "AGENT_TOKEN",
    "AI_GATEWAY_TOKEN",
    "THEIR_OWN_SECRET",
  ]);
  let record = gateway.stored.at(-1)!;
  assertEquals(record.removedSecrets, ["OPENAI_API_KEY"]);
  // The removal deployed a version of its own, which is the one that answers.
  assertEquals(
    record.versionId,
    account.workers.get("swamp-agents")!.versionId,
  );
  assertEquals(record.ready, true);

  // Once more, and nothing is left to remove.
  const changes = account.changes.length;
  await deployment.deploy(args());
  assertEquals(account.changes.slice(changes), ["deploy swamp-agents"]);
  assertEquals(gateway.stored.at(-1)!.removedSecrets, undefined);

  // With the agent off, its gateway token goes, and AGENT_TOKEN stays.
  const off = contextOf({}, "definition-1", codex.stored);
  await new Deployment(off, account.connect)
    .deploy(args({ dropContainers: true }));
  record = off.stored.at(-1)!;
  assertEquals(record.removedSecrets, ["AI_GATEWAY_TOKEN"]);
  assertEquals([...secrets].toSorted(), ["AGENT_TOKEN", "THEIR_OWN_SECRET"]);
  assertEquals(record.ready, true);
  const seen = JSON.stringify([codex.stored, codex.logs, gateway.logs]);
  for (const secret of [TOKEN, OPENAI, GATEWAY]) {
    assert(!seen.includes(secret), "a key is in a record or log");
  }
});

Deno.test("status reports the container applications", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf(BOTH);
  const deployment = new Deployment(ctx, account.connect);
  await deployment.deploy(args());
  const [claude] = account.applications.values();
  claude.activeInstances = 3;
  await deployment.status();
  const record = ctx.stored.at(-1)!;
  assertEquals(record.status, "deployed");
  assertEquals(
    Object.keys((record.containers as JsonRecord[])[0]),
    ["agent", "name", "id", "activeInstances"],
  );
  assertEquals(
    (record.containers as JsonRecord[]).map(({ name, activeInstances }) => [
      name,
      activeInstances,
    ]),
    [["swamp-agents-claude", 3], ["swamp-agents-codex", 0]],
  );
});

Deno.test("delete removes the containers and every tag of their image, also when tags share one, and can be repeated", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf(BOTH);
  const deployment = new Deployment(ctx, account.connect);
  // Two tags of one image, and a third of another.
  await deployment.deploy(args());
  await deployment.deploy(args());
  account.digest = "sha256:second";
  await deployment.deploy(args());
  const [repository] = imageRepositories("swamp-agents");
  assertEquals(account.images, [
    `${repository}:wrangler-1`,
    `${repository}:wrangler-2`,
    `${repository}:wrangler-3`,
  ]);
  // Somebody else's image stays.
  account.registry.set("other", new Map([["v1", "sha256:first"]]));

  // A failure leaves the Worker, so that delete can find the rest again.
  account.failing.add("wrangler-3");
  const before = account.changes.length;
  await assertRejects(
    () => deployment.delete({ deleteConversations: true }),
    Error,
    "500",
  );
  assertEquals(account.changes.slice(before), [
    "delete application swamp-agents-claude",
    "delete application swamp-agents-codex",
    "delete image swamp-agents-claudeagent-agent:wrangler-1",
    "delete image swamp-agents-claudeagent-agent:wrangler-3",
  ]);
  assert(account.workers.has("swamp-agents"));

  await deployment.delete({ deleteConversations: true });
  assertEquals(account.workers.size, 0);
  assertEquals(account.applications.size, 0);
  assertEquals(account.images, ["other:v1"]);
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
  assertEquals(account.changes.at(-1), "delete swamp-agents");

  // An image that was left after the Worker went is found by the record.
  account.registry.set(repository, new Map([["wrangler-9", "sha256:x"]]));
  await deployment.delete({ deleteConversations: true });
  assertEquals(account.images, ["other:v1"]);
  await deployment.delete({ deleteConversations: true });
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
});

Deno.test("delete removes the container applications that outlived their Worker, and nobody else's", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf(BOTH);
  await new Deployment(ctx, account.connect).deploy(args());
  // Deleted outside this behavior, which leaves its containers running.
  account.workers.delete("swamp-agents");
  const theirs = [
    ["other-agents-claude", "a1"],
    ["swamp-agents-claude-2", "a2"],
    ["swamp-agents-x-codex", "a3"],
  ];
  for (const [name, id] of theirs) {
    account.applications.set(id, { id, name, namespaceId: id });
  }

  // Another behavior with the same workerName never deployed it.
  const before = account.changes.length;
  await new Deployment(contextOf({}, "definition-2"), account.connect)
    .delete({ deleteConversations: true });
  assertEquals(account.changes.slice(before), []);

  await new Deployment(ctx, account.connect)
    .delete({ deleteConversations: true });
  assertEquals(
    account.changes.slice(before).filter((each) =>
      each.startsWith("delete application")
    ),
    [
      "delete application swamp-agents-claude",
      "delete application swamp-agents-codex",
    ],
  );
  assertEquals([...account.applications.keys()], ["a1", "a2", "a3"]);
  assertEquals(account.images, [], "their image went too");
  assertEquals(ctx.stored.at(-1)!.status, "deleted");

  const changes = account.changes.length;
  await new Deployment(ctx, account.connect)
    .delete({ deleteConversations: true });
  assertEquals(account.changes.slice(changes), []);
});

Deno.test("delete fails if a container application is still there", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  account.follow = app;
  const ctx = contextOf(BOTH);
  const deployment = new Deployment(ctx, account.connect);
  await deployment.deploy(args());
  account.deletes = false;
  await assertRejects(
    () => deployment.delete({ deleteConversations: true }),
    CloudflareAgentsError,
    "still has the container application swamp-agents-claude",
  );
  assert(account.workers.has("swamp-agents"));
  assertEquals(ctx.stored.at(-1)!.status, "deployed");
});

/** Wrangler's runs, each answered by `answer` with what it reports. */
function fakeWrangler(
  answer: (
    args: string[],
  ) => { code?: number; report?: JsonRecord; stdout?: string },
) {
  const runs: { command: Command; secretsFile?: string }[] = [];
  const run = async (command: Command) => {
    const file = command.args.find((arg) => arg.startsWith("--secrets-file="))
      ?.slice("--secrets-file=".length);
    runs.push({
      command,
      secretsFile: file && await Deno.readTextFile(file),
    });
    const { code = 0, report, stdout = "" } = answer(command.args);
    const output = command.env.WRANGLER_OUTPUT_FILE_PATH;
    if (report && output) {
      await Deno.writeTextFile(output, JSON.stringify(report) + "\n");
    }
    return { code, stdout, stderr: "" };
  };
  return { runs, run };
}

Deno.test("Wrangler gets the secrets in a private file only, never in its arguments or environment", async () => {
  const dir = await Deno.makeTempDir();
  const apiToken = `api-${crypto.randomUUID()}`;
  const { runs, run } = fakeWrangler(([, command]) =>
    command === "deploy"
      ? {
        report: {
          type: "deploy",
          version_id: "v1",
          targets: ["https://a.example"],
        },
      }
      : {}
  );
  const wrangler = await Wrangler.install(
    dir,
    { apiToken },
    new AbortController().signal,
    run,
  );
  const secrets = {
    AGENT_TOKEN: TOKEN,
    ANTHROPIC_API_KEY: ANTHROPIC,
    OPENAI_API_KEY: OPENAI,
    AI_GATEWAY_TOKEN: GATEWAY,
  };
  assertEquals(await wrangler.deploy(secrets), {
    versionId: "v1",
    urls: ["https://a.example"],
  });
  const deploy = runs.find(({ command }) => command.args[1] === "deploy")!;
  assertEquals(JSON.parse(deploy.secretsFile!), secrets);
  const seen = JSON.stringify(
    runs.map(({ command: { args, env } }) => ({ args, env })),
  );
  for (const secret of Object.values(secrets)) {
    assert(!seen.includes(secret), "a secret is in an argument or variable");
  }
  // Only Wrangler gets the API token, and only in its environment.
  assertEquals(runs[0].command.file, "npm");
  assert(!JSON.stringify(runs[0].command).includes(apiToken));
  assertEquals(deploy.command.env.CLOUDFLARE_API_TOKEN, apiToken);
  assertEquals(
    [...Deno.readDirSync(dir)].filter(({ name }) => name.startsWith("secrets")),
    [],
    "the file is gone",
  );
  await Deno.remove(dir, { recursive: true });
});

Deno.test("Wrangler's answers about containers and images are read as Cloudflare means them", async () => {
  const dir = await Deno.makeTempDir();
  const missing = "0123456789abcdef0123456789abcdef";
  const { runs, run } = fakeWrangler((args) => {
    if (args[0] === "info") return { code: 1, stdout: "Cannot connect" };
    const [, ...command] = args;
    if (command[0] === "containers" && command[1] === "info") {
      return command[2] === missing
        ? {
          code: 1,
          report: {
            type: "command-failed",
            message: JSON.stringify({
              error: "Response body when an Application is not found",
            }),
          },
        }
        : {
          stdout: JSON.stringify({
            id: command[2],
            name: "swamp-agents-claude",
            created_at: "2026-12-17T00:00:00Z",
            health: { instances: { active: 2 } },
          }),
        };
    }
    if (command[1] === "images" && command[2] === "list") {
      return {
        stdout: JSON.stringify([
          { name: "swamp-agents-claudeagent-agent", tags: ["wrangler-a"] },
          { name: "swamp-agents-claudeagent-agent-x", tags: ["other"] },
        ]),
      };
    }
    return {};
  });
  const wrangler = await Wrangler.install(
    dir,
    {},
    new AbortController().signal,
    run,
  );
  assertEquals(await wrangler.application(missing), undefined);
  assertEquals(await wrangler.application("f".repeat(32)), {
    id: "f".repeat(32),
    name: "swamp-agents-claude",
    activeInstances: 2,
    createdAt: "2026-12-17T00:00:00Z",
  });
  assertEquals(
    await wrangler.imageTags("swamp-agents-claudeagent-agent"),
    ["wrangler-a"],
  );
  await wrangler.removeImage("swamp-agents-claudeagent-agent", "wrangler-a");
  assertEquals(runs.at(-1)!.command.args.slice(1, 6), [
    "containers",
    "images",
    "delete",
    "swamp-agents-claudeagent-agent:wrangler-a",
    "--skip-confirmation",
  ]);
  await assertRejects(
    () => wrangler.checkDocker(),
    CloudflareAgentsError,
    "The containers need Docker",
  );
  await Deno.remove(dir, { recursive: true });
});

Deno.test("Wrangler lists and removes secrets by name", async () => {
  const dir = await Deno.makeTempDir();
  const { runs, run } = fakeWrangler(([, ...command]) =>
    command[0] === "secret" && command[1] === "list"
      ? {
        stdout: JSON.stringify(
          [
            { name: "AGENT_TOKEN", type: "secret_text" },
            { name: "OPENAI_API_KEY", type: "secret_text" },
          ],
          null,
          "  ",
        ),
      }
      : {}
  );
  const wrangler = await Wrangler.install(
    dir,
    {},
    new AbortController().signal,
    run,
  );
  assertEquals(await wrangler.secretNames("swamp-agents"), [
    "AGENT_TOKEN",
    "OPENAI_API_KEY",
  ]);
  assertEquals(runs.at(-1)!.command.args.slice(1, 5), [
    "secret",
    "list",
    "--name=swamp-agents",
    "--format=json",
  ]);
  await wrangler.removeSecret("swamp-agents", "OPENAI_API_KEY");
  assertEquals(runs.at(-1)!.command.args.slice(1, 5), [
    "secret",
    "delete",
    "OPENAI_API_KEY",
    "--name=swamp-agents",
  ]);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("container applications are listed from every page, with the login Wrangler has", async () => {
  await using cloudflare = new FakeCloudflare();
  const made = Array.from(
    { length: 230 },
    (_, i) => cloudflare.addApplication(`worker-${i}-claude`),
  );
  const dir = await Deno.makeTempDir();
  const signal = new AbortController().signal;
  const { runs, run } = fakeWrangler(([, ...command]) => {
    if (command[0] === "auth") {
      return { stdout: JSON.stringify({ type: "oauth", token: API_TOKEN }) };
    }
    if (command[0] === "whoami") {
      return { stdout: JSON.stringify({ accounts: [{ id: ACCOUNT_ID }] }) };
    }
    return {};
  });
  const base = Deno.env.get("CLOUDFLARE_API_BASE_URL");
  Deno.env.set("CLOUDFLARE_API_BASE_URL", cloudflare.url);
  try {
    // With the token it is given.
    const given = await Wrangler.install(
      dir,
      { apiToken: API_TOKEN, accountId: ACCOUNT_ID },
      signal,
      run,
    );
    const found = await given.listApplications();
    assertEquals(found.map(({ id }) => id), made.map(({ id }) => id));
    assertEquals(found[0], {
      id: made[0].id,
      name: "worker-0-claude",
      activeInstances: 1,
      createdAt: made[0].created_at,
      namespaceId: made[0].id,
    });
    const pages = cloudflare.seen.filter((each) =>
      each.includes("/applications")
    );
    assertEquals(pages.length, 3);
    assertEquals(runs.length, 1, "Wrangler was only installed");

    // With Wrangler's own login, for its only account.
    const login = await Wrangler.install(dir, {}, signal, run);
    assertEquals((await login.listApplications()).length, 230);
    assertEquals(
      runs.slice(2).map(({ command }) => command.args.slice(1, 3)),
      [["auth", "token"], ["whoami", "--json"]],
    );

    const wrong = await Wrangler.install(
      dir,
      { apiToken: "wrong", accountId: ACCOUNT_ID },
      signal,
      run,
    );
    await assertRejects(
      () => wrong.listApplications(),
      CloudflareAgentsError,
      "403 Authentication error",
    );
  } finally {
    if (base === undefined) Deno.env.delete("CLOUDFLARE_API_BASE_URL");
    else Deno.env.set("CLOUDFLARE_API_BASE_URL", base);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a program gets only the environment it is given, and no shell", async () => {
  Deno.env.set("CANARY_FOR_PROCESS_TEST", "secret");
  const { code, stdout } = await runCommand({
    file: "/bin/sh",
    args: ["-c", 'env; echo "$1"', "sh", "$(echo run) ; `echo run`"],
    cwd: root,
    env: { ONLY: "this" },
    signal: new AbortController().signal,
  });
  Deno.env.delete("CANARY_FOR_PROCESS_TEST");
  assertEquals(code, 0);
  assertStringIncludes(stdout, "ONLY=this");
  assertStringIncludes(stdout, "$(echo run) ; `echo run`");
  assert(!stdout.includes("CANARY_FOR_PROCESS_TEST"));
});

Deno.test("cancelling stops a program and everything it started", async () => {
  const dir = await Deno.makeTempDir();
  const controller = new AbortController();
  const running = runCommand({
    file: "/bin/sh",
    args: ["-c", "(sleep 60 & echo $! > child; wait) & wait"],
    cwd: dir,
    env: { PATH: Deno.env.get("PATH")! },
    signal: controller.signal,
  });
  while (!await exists(`${dir}/child`)) {
    await new Promise((done) => setTimeout(done, 20));
  }
  controller.abort(new Error("cancelled"));
  await assertRejects(() => running, Error, "cancelled");
  const pid = (await Deno.readTextFile(`${dir}/child`)).trim();
  const { success } = await new Deno.Command("ps", { args: ["-p", pid] })
    .output();
  assertEquals(success, false, "the grandchild is gone");
  await Deno.remove(dir, { recursive: true });
});
