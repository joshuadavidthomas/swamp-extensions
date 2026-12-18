// SPDX-License-Identifier: MIT
/** Tests of the deployment behavior, with Cloudflare and cf faked. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import type { z } from "npm:zod@4";
import { MARKER, resolveContainerImage } from "./_lib/app_files.ts";
import {
  Deployment,
  type DeploymentContext,
  type DeploymentGlobals,
} from "./_lib/deployments.ts";
import {
  Cf,
  CfCommandError,
  type Cloudflare,
  type ContainerApplication,
  type DeployedWorker,
} from "./_lib/cloudflare.ts";
import { CloudflareAgentsError } from "./_lib/errors.ts";
import { type Command, runCommand } from "./_lib/process.ts";
import { type JsonRecord, PROTOCOL_VERSION } from "./_lib/schemas.ts";
import { appReply, FakeApp, TOKEN } from "./_lib/test_support.ts";
import { behavior } from "./deployment.ts";

const root = new URL("../..", import.meta.url).pathname;

interface FakeImage {
  name: string;
  tags: string[];
}

/** An account with Workers, as cf leaves them, and the folders it deployed from. */
class FakeAccount implements Cloudflare {
  readonly workers = new Map<string, DeployedWorker>();
  readonly secrets: Record<string, string>[];
  readonly dirs: string[] = [];
  readonly appFiles: string[][] = [];
  readonly envs: Record<string, string>[] = [];
  readonly containerApplications: ContainerApplication[] = [];
  readonly imageRegistry: FakeImage[] = [];
  /** Every call that changes something, in order. */
  readonly changes: string[] = [];
  urls: string[] = [];
  /** Whether a delete does what it says. */
  deletes = true;
  /** An app that answers with each new version, as soon as it is deployed. */
  follow?: FakeApp;
  #versions = 0;

  constructor() {
    this.secrets = [];
  }

  connect = (
    dir: string,
    _ctx: DeploymentContext,
    env: Record<string, string>,
  ): Promise<Cloudflare> => {
    this.dirs.push(dir);
    this.envs.push(env);
    this.appFiles.push([...Deno.readDirSync(dir)].map((entry) => entry.name));
    return Promise.resolve(this);
  };

  find(name: string): Promise<DeployedWorker | undefined> {
    return Promise.resolve(this.workers.get(name));
  }

  deploy(secrets: Record<string, string>) {
    const env = this.envs.at(-1) ?? {};
    const name = env.SWAMP_AGENTS_WORKER_NAME ?? "swamp-agents";
    const versionId = `version-${++this.#versions}`;
    this.secrets.push(secrets);
    this.changes.push(`deploy ${name}`);
    this.workers.set(name, {
      versionId,
      deployedAt: new Date().toISOString(),
      vars: {
        [MARKER]: env.SWAMP_AGENTS_MARKER ?? "",
        PI_MODEL: env.SWAMP_AGENTS_PI_MODEL ?? "",
      },
    });
    this.#live(versionId);
    return Promise.resolve({ versionId, urls: this.urls });
  }

  /** A new version is live, and the app answers with it. */
  #live(versionId: string): void {
    if (this.follow) {
      this.follow.info = { ...this.follow.info, version: versionId };
    }
  }

  applications(name: string): Promise<ContainerApplication[]> {
    return Promise.resolve(
      this.containerApplications.filter((application) =>
        application.name === name
      ),
    );
  }

  deleteApplication(id: string): Promise<void> {
    this.changes.push(`delete application ${id}`);
    const index = this.containerApplications.findIndex((each) =>
      each.id === id
    );
    if (index >= 0) this.containerApplications.splice(index, 1);
    return Promise.resolve();
  }

  images(): Promise<FakeImage[]> {
    return Promise.resolve(this.imageRegistry.map(({ name, tags }) => ({
      name,
      tags: [...tags],
    })));
  }

  deleteImage(reference: string): Promise<void> {
    this.changes.push(`delete image ${reference}`);
    const index = reference.lastIndexOf(":");
    const name = reference.slice(0, index);
    const tag = reference.slice(index + 1);
    const image = this.imageRegistry.find((each) =>
      each.name === name && each.tags.includes(tag)
    );
    if (image) {
      image.tags = image.tags.filter((each) => each !== tag);
    }
    return Promise.resolve();
  }

  remove(name: string): Promise<void> {
    this.changes.push(`delete ${name}`);
    if (this.deletes) this.workers.delete(name);
    return Promise.resolve();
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
  const ctx = contextOf({
    piModel: "@cf/other/model",
    artifactsNamespace: "my-pi",
  });

  await new Deployment(ctx, account.connect).deploy(args());

  const record = ctx.stored.at(-1)!;
  assertEquals(record.status, "deployed");
  assertEquals(record.url, app.url);
  assertEquals(record.versionId, "version-1");
  assertEquals(record.protocol, PROTOCOL_VERSION);
  assertEquals(record.providers, { pi: { defaultModel: "@cf/fake/model" } });
  assertEquals(record.ready, true);
  assertEquals(record.problem, undefined);

  const env = account.envs[0]!;
  assertEquals(env.SWAMP_AGENTS_WORKER_NAME, "swamp-agents");
  assertEquals(env.SWAMP_AGENTS_PI_MODEL, "@cf/other/model");
  assertEquals(env.SWAMP_AGENTS_ARTIFACTS_NAMESPACE, "my-pi");
  assertEquals(
    env.SWAMP_AGENTS_MARKER,
    "@josh/cloudflare-agents:definition-1",
  );
  assertEquals(env.SWAMP_AGENTS_DOCKERFILE, undefined);
  assertEquals(env.SWAMP_AGENTS_IMAGE_REFERENCE, undefined);
  assertEquals(account.secrets, [{ AGENT_TOKEN: TOKEN }]);
  assert(!JSON.stringify(env).includes(TOKEN));
  const files = account.appFiles[0]!;
  assert(files.includes("cloudflare.config.ts"));
  assert(files.includes("vite.config.ts"));
  assert(!JSON.stringify(ctx.stored).includes(TOKEN));
  assertEquals(await exists(account.dirs[0]), false, "the folder is gone");
});

Deno.test("deploy defaults the Artifacts namespace to default", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  await new Deployment(ctx, account.connect).deploy(args());
  assertEquals(account.envs[0]!.SWAMP_AGENTS_ARTIFACTS_NAMESPACE, "default");
});

Deno.test("the Artifacts namespace must be a valid name", () => {
  for (const name of ["a", "", "-bad", "has space", "x".repeat(64)]) {
    assert(
      !behavior.globalArguments.safeParse({
        agentToken: TOKEN,
        artifactsNamespace: name,
      })
        .success,
      name,
    );
  }
  assert(
    behavior.globalArguments.safeParse({
      agentToken: TOKEN,
      artifactsNamespace: "my-pi_1.name",
    }).success,
  );
});

Deno.test("deploy uses the shipped Dockerfile by default", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  await new Deployment(contextOf(), account.connect).deploy(args());
  assertEquals(account.envs[0]!.SWAMP_AGENTS_DOCKERFILE, undefined);
  assertEquals(await exists(`${root}app/container/Dockerfile`), true);
});

Deno.test("deploy passes a caller's Dockerfile or prebuilt image", async () => {
  await using app = new FakeApp();
  const directDir = await Deno.makeTempDir();
  const direct = `${directDir}/Dockerfile`;
  try {
    await Deno.writeTextFile(
      direct,
      'FROM scratch\nENTRYPOINT ["/usr/local/bin/computerd"]\n',
    );
    const account = new FakeAccount();
    account.urls = [app.url];
    await new Deployment(
      contextOf({ containerImage: direct }),
      account.connect,
    ).deploy(args());
    assertEquals(
      account.envs[0]!.SWAMP_AGENTS_DOCKERFILE,
      await Deno.realPath(direct),
    );
    assertEquals(account.envs[0]!.SWAMP_AGENTS_IMAGE_REFERENCE, undefined);

    const reference =
      "registry.cloudflare.com/0123456789abcdef0123456789abcdef/my-agent:1.2.3";
    const other = new FakeAccount();
    other.urls = [app.url];
    await new Deployment(
      contextOf({ containerImage: reference }),
      other.connect,
    ).deploy(args());
    assertEquals(
      other.envs[0]!.SWAMP_AGENTS_IMAGE_REFERENCE,
      reference,
    );
    assertEquals(other.envs[0]!.SWAMP_AGENTS_DOCKERFILE, undefined);
  } finally {
    await Deno.remove(directDir, { recursive: true });
  }
});

Deno.test("containerImage accepts an existing Dockerfile or an image reference", async () => {
  assertEquals(await resolveContainerImage(undefined), {
    kind: "dockerfile",
  });
  const fileDir = await Deno.makeTempDir();
  const file = `${fileDir}/Dockerfile`;
  try {
    await Deno.writeTextFile(file, "FROM scratch\n");
    assertEquals(
      await resolveContainerImage(file),
      { kind: "dockerfile", path: await Deno.realPath(file) },
    );
  } finally {
    await Deno.remove(fileDir, { recursive: true });
  }
  for (
    const reference of [
      "nginx:latest",
      "ghcr.io/example/agent:1.2.3",
      `registry.cloudflare.com/0123456789abcdef0123456789abcdef/app@sha256:${
        "a".repeat(64)
      }`,
      `0123456789abcdef0123456789abcdef/app@sha256:${"a".repeat(64)}`,
    ]
  ) {
    assertEquals(await resolveContainerImage(reference), {
      kind: "reference",
      reference,
    });
  }
  for (const bad of ["", "Dockerfile", "./no-such/Dockerfile", "not a ref"]) {
    await assertRejects(
      () => resolveContainerImage(bad),
      CloudflareAgentsError,
    );
  }
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => resolveContainerImage(dir),
      CloudflareAgentsError,
      "directory",
    );
  } finally {
    await Deno.remove(dir);
  }
});

Deno.test("deploy refuses a bad containerImage before making a folder", async () => {
  const account = new FakeAccount();
  const ctx = contextOf({ containerImage: "./no-such/Dockerfile" });
  await assertRejects(
    () => new Deployment(ctx, account.connect).deploy(args()),
    CloudflareAgentsError,
  );
  assertEquals(account.dirs, []);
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
    deployedAt: new Date().toISOString(),
    vars: {},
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
  assertEquals(ctx.stored.at(-1)!.versionId, "version-1");
  assert(ctx.stored.at(-1)!.deployedAt !== undefined);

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

Deno.test("delete asks first, deletes applications, images, then its Worker, and checks that it is gone", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  const deployment = new Deployment(ctx, account.connect);
  await deployment.deploy(args());
  account.containerApplications.push({
    id: "app-1",
    name: "swamp-agents-piagent",
  });
  account.imageRegistry.push(
    {
      name: "swamp-agents-piagent-app",
      tags: ["tag1", "tag2"],
    },
    {
      name: "cloudflare-build/abc/swamp-agents-piagent-app",
      tags: ["build"],
    },
    { name: "someone-else", tags: ["keep"] },
  );
  account.changes.length = 0;

  await assertRejects(
    () => deployment.delete({ deleteConversations: false }),
    CloudflareAgentsError,
    "deletes every conversation",
  );
  assertEquals(account.containerApplications.length, 1);
  assertEquals(account.workers.size, 1);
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
  assertEquals(account.containerApplications.length, 0);
  assertEquals(
    account.imageRegistry.find(({ name }) => name === "someone-else")?.tags,
    ["keep"],
  );
  account.deletes = true;
  account.containerApplications.push({
    id: "app-2",
    name: "swamp-agents-piagent",
  });
  account.imageRegistry.push({
    name: "swamp-agents-piagent-app",
    tags: ["tag3"],
  });
  account.changes.length = 0;
  await deployment.delete({ deleteConversations: true });
  assertEquals(account.workers.size, 0);
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
  assertEquals(ctx.stored.at(-1)!.url, undefined);
  const order = account.changes;
  assert(order[0]!.startsWith("delete application"), order.join(", "));
  assert(order.includes("delete image swamp-agents-piagent-app:tag3"));
  assertEquals(order.at(-1), "delete swamp-agents");
  assertEquals(
    account.imageRegistry.filter(({ tags }) => tags.length > 0).map(
      ({ name }) => name,
    ),
    ["someone-else"],
  );
  // Nothing is left to delete, which is what was asked for.
  await deployment.delete({ deleteConversations: true });
  assertEquals(ctx.stored.at(-1)!.status, "deleted");
});

/** cf's runs, each answered by `answer`. */
function fakeCf(
  answer: (
    command: Command,
    cfArgs: string[],
  ) => { code?: number; stdout?: string; stderr?: string },
) {
  const runs: Command[] = [];
  const run = (command: Command) => {
    const cfArgs = command.file === "npx" && command.args[0] === "cf"
      ? command.args.slice(1)
      : [];
    runs.push(command);
    return Promise.resolve({
      code: 0,
      stdout: "",
      stderr: "",
      ...answer(command, cfArgs),
    });
  };
  return { runs, run };
}

Deno.test("cf gets app secrets in a private file only, never in its arguments or environment", async () => {
  const dir = await Deno.makeTempDir();
  const apiToken = `api-${crypto.randomUUID()}`;
  let secretsFile: string | undefined;
  let secretsText: string | undefined;
  const { runs, run } = fakeCf((command, cfArgs) => {
    if (command.file === "npm") return {};
    if (cfArgs[0] === "deploy") {
      const path = cfArgs[cfArgs.indexOf("--secrets-file") + 1];
      secretsFile = path;
      secretsText = Deno.readTextFileSync(path);
      return {
        stderr:
          "Current Version ID: v1\n  https://swamp-agents.fake.workers.dev\n",
      };
    }
    return {};
  });
  const cf = await Cf.install(
    dir,
    { apiToken, accountId: "0123456789abcdef0123456789abcdef" },
    { SWAMP_AGENTS_WORKER_NAME: "swamp-agents" },
    new AbortController().signal,
    run,
  );
  const secrets = { AGENT_TOKEN: TOKEN };
  assertEquals(await cf.deploy(secrets), {
    versionId: "v1",
    urls: ["https://swamp-agents.fake.workers.dev"],
  });
  assert(secretsFile, "deploy got a secrets file");
  assertEquals(JSON.parse(secretsText!), secrets);
  const deploy = runs.find((command) =>
    command.args[0] === "cf" && command.args[1] === "deploy"
  )!;
  assertEquals(
    deploy.args.slice(0, 2),
    ["cf", "deploy"],
  );
  assert(deploy.args.includes("--containers-rollout"));
  assertEquals(
    deploy.args[deploy.args.indexOf("--containers-rollout") + 1],
    "immediate",
  );
  const seen = JSON.stringify(
    runs.map(({ args, env }) => ({ args, env })),
  );
  assert(!seen.includes(TOKEN), "AGENT_TOKEN is in an argument or variable");
  // Only cf gets the API token, and only in its environment.
  assertEquals(runs[0].file, "npm");
  assert(!JSON.stringify(runs[0]).includes(apiToken));
  assertEquals(deploy.env.CLOUDFLARE_API_TOKEN, apiToken);
  assertEquals(deploy.env.SWAMP_AGENTS_WORKER_NAME, "swamp-agents");
  assertEquals(
    [...Deno.readDirSync(dir)].filter(({ name }) => name.startsWith("secrets")),
    [],
    "the file is gone",
  );
  await Deno.remove(dir, { recursive: true });
});

Deno.test("cf reads the live version's plain variables", async () => {
  const dir = await Deno.makeTempDir();
  const { run } = fakeCf((command, cfArgs) => {
    if (command.file === "npm") return {};
    if (
      cfArgs[0] === "workers" && cfArgs[1] === "versions" &&
      cfArgs[2] === "get" && cfArgs.at(-1) === "swamp-agents"
    ) {
      return {
        stdout: JSON.stringify({
          id: "v1",
          metadata: { created_on: "2026-12-17T00:00:00Z" },
          bindings: [
            { type: "plain_text", name: "PI_MODEL", text: "@cf/model" },
            { type: "secret_text", name: "AGENT_TOKEN" },
            { type: "artifacts", name: "ARTIFACTS", namespace: "default" },
          ],
        }),
      };
    }
    return { code: 1, stderr: "404 Not Found 10007" };
  });
  const cf = await Cf.install(
    dir,
    {},
    {},
    new AbortController().signal,
    run,
  );
  assertEquals(await cf.find("swamp-agents"), {
    versionId: "v1",
    deployedAt: "2026-12-17T00:00:00.000Z",
    vars: { PI_MODEL: "@cf/model" },
  });
  assertEquals(await cf.find("missing"), undefined);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("cf lists and deletes container applications and images", async () => {
  const dir = await Deno.makeTempDir();
  const { runs, run } = fakeCf((command, cfArgs) => {
    if (command.file === "npm") return {};
    if (cfArgs[0] === "containers" && cfArgs[1] === "applications") {
      return {
        stdout: JSON.stringify([
          { id: "app-1", name: "swamp-agents-piagent" },
          { id: "app-2", name: "other" },
        ]),
      };
    }
    if (cfArgs[0] === "containers" && cfArgs[1] === "images") {
      return {
        stdout: JSON.stringify([
          {
            name: "cloudflare-build/abc/swamp-agents-piagent-app",
            tags: ["t"],
          },
        ]),
      };
    }
    return {};
  });
  const cf = await Cf.install(dir, {}, {}, new AbortController().signal, run);
  assertEquals(await cf.applications("swamp-agents-piagent"), [
    { id: "app-1", name: "swamp-agents-piagent" },
  ]);
  assertEquals(await cf.images(), [
    { name: "cloudflare-build/abc/swamp-agents-piagent-app", tags: ["t"] },
  ]);
  await cf.deleteApplication("app-1");
  await cf.deleteImage("cloudflare-build/abc/swamp-agents-piagent-app:t");
  await cf.remove("swamp-agents");
  const calls = runs.filter((command) => command.file === "npx")
    .map((command) => command.args.slice(1));
  assertEquals(calls, [
    ["containers", "applications", "list", "--name", "swamp-agents-piagent"],
    ["containers", "images", "list"],
    ["containers", "applications", "delete", "app-1", "--force"],
    [
      "containers",
      "images",
      "delete",
      "cloudflare-build/abc/swamp-agents-piagent-app:t",
      "--force",
    ],
    ["workers", "delete", "swamp-agents", "--force"],
  ]);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("cf reports Cloudflare's API error from a failed deploy, not Docker push progress", async () => {
  const dir = await Deno.makeTempDir();
  const apiToken = `api-${crypto.randomUUID()}`;
  const layers = Array.from(
    { length: 120 },
    (_, index) => `${(index + 1).toString(16).padStart(12, "0")}: Pushed`,
  );
  const progress = [
    `Pushing with token ${apiToken}`,
    "Preparing",
    ...layers,
    "a1b2c3d4e5f6: Preparing",
    "a1b2c3d4e5f6: Waiting",
    "a1b2c3d4e5f6: Pushed",
    "digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef size: 1234",
  ].join("\n");
  const apiError = {
    error: {
      kind: "api",
      message:
        "The compatibility flag experimental is experimental and cannot yet be used in Workers deployed to Cloudflare. [code: 10021]",
    },
  };
  const { run } = fakeCf((command, cfArgs) => {
    if (command.file === "npm") return {};
    if (cfArgs[0] === "deploy") {
      return {
        code: 1,
        stderr: `${progress}\n${JSON.stringify(apiError)}\n`,
      };
    }
    return {};
  });
  const cf = await Cf.install(
    dir,
    { apiToken },
    {},
    new AbortController().signal,
    run,
  );
  let message = "";
  try {
    await cf.deploy({ AGENT_TOKEN: TOKEN });
  } catch (error) {
    assert(error instanceof CfCommandError, "cf deploy failed");
    message = error.message;
  }
  assert(
    message.startsWith("cf deploy --secrets-file ") &&
      message.endsWith(` failed: ${apiError.error.message}`),
    message,
  );
  assert(!message.includes(apiToken), "the token is redacted");
  for (const noise of ["Waiting", "Pushed", "Preparing", "digest:"]) {
    assert(!message.includes(noise), `the error has no ${noise}`);
  }
  await Deno.remove(dir, { recursive: true });
});

Deno.test("cf reports the last meaningful lines when there is no API error", async () => {
  const dir = await Deno.makeTempDir();
  const { run } = fakeCf((command, cfArgs) => {
    if (command.file === "npm") return {};
    if (cfArgs[0] === "workers" && cfArgs[1] === "delete") {
      return {
        code: 1,
        stderr: [
          "Preparing",
          "a1b2c3d4e5f6: Waiting",
          "a1b2c3d4e5f6: Pushed",
          "digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          "Could not find a Worker named missing.",
          "",
        ].join("\n"),
      };
    }
    return {};
  });
  const cf = await Cf.install(dir, {}, {}, new AbortController().signal, run);
  await assertRejects(
    () => cf.remove("missing"),
    CfCommandError,
    "cf workers delete missing failed: Could not find a Worker named missing.",
  );
  await Deno.remove(dir, { recursive: true });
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
