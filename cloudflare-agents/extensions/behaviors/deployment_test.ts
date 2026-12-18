// SPDX-License-Identifier: MIT
/** Tests of the deployment behavior, with Cloudflare and Wrangler faked. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import type { z } from "npm:zod@4";
import { MARKER } from "./_lib/app_files.ts";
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
  type DeployedWorker,
  Wrangler,
} from "./_lib/wrangler.ts";
import { behavior } from "./deployment.ts";

const root = new URL("../..", import.meta.url).pathname;

/** An account with Workers, as Wrangler leaves them, and the folders it deployed from. */
class FakeAccount implements Cloudflare {
  readonly workers = new Map<string, DeployedWorker>();
  readonly secrets: Record<string, string>[] = [];
  readonly configs: JsonRecord[] = [];
  readonly dirs: string[] = [];
  /** Every call that changes something, in order. */
  readonly changes: string[] = [];
  urls: string[] = [];
  /** Whether a delete does what it says. */
  deletes = true;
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
    this.workers.set(config.name, {
      versionId,
      deployedAt: new Date().toISOString(),
      vars: config.vars,
    });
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

  const [config] = account.configs;
  const vars = config.vars as JsonRecord;
  assertEquals(config.name, "swamp-agents");
  assertEquals(vars.PI_MODEL, "@cf/other/model");
  assertEquals(vars[MARKER], "@josh/cloudflare-agents:definition-1");
  assertEquals(config.artifacts, [{
    binding: "ARTIFACTS",
    namespace: "my-pi",
  }]);
  assertEquals(account.secrets, [{ AGENT_TOKEN: TOKEN }]);
  assert(!JSON.stringify(account.configs).includes(TOKEN));
  assert(!JSON.stringify(ctx.stored).includes(TOKEN));
  assertEquals(await exists(account.dirs[0]), false, "the folder is gone");
});

Deno.test("deploy defaults the Artifacts namespace to default", async () => {
  await using app = new FakeApp();
  const account = new FakeAccount();
  account.urls = [app.url];
  const ctx = contextOf();
  await new Deployment(ctx, account.connect).deploy(args());
  assertEquals(account.configs[0].artifacts, [{
    binding: "ARTIFACTS",
    namespace: "default",
  }]);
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
  const { runs, run } = fakeWrangler(([, ...command]) =>
    command[0] === "deploy"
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
  const secrets = { AGENT_TOKEN: TOKEN };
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

Deno.test("Wrangler reads the live version's plain variables", async () => {
  const dir = await Deno.makeTempDir();
  const { run } = fakeWrangler(([, ...command]) => {
    if (command[0] === "deployments" && command[1] === "status") {
      return {
        stdout: JSON.stringify({
          created_on: "2026-12-17T00:00:00Z",
          versions: [{ version_id: "v1", percentage: 100 }],
        }),
      };
    }
    if (command[0] === "versions" && command[1] === "view") {
      return {
        stdout: JSON.stringify({
          resources: {
            bindings: [
              { type: "plain_text", name: "PI_MODEL", text: "@cf/model" },
              { type: "secret_text", name: "AGENT_TOKEN" },
              { type: "artifacts", name: "ARTIFACTS", namespace: "default" },
            ],
          },
        }),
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
  assertEquals(await wrangler.find("swamp-agents"), {
    versionId: "v1",
    deployedAt: "2026-12-17T00:00:00.000Z",
    vars: { PI_MODEL: "@cf/model" },
  });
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
