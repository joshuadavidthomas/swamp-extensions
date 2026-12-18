/**
 * Proves `deploy` and `delete`: the real Wrangler and Docker build the image
 * and send everything to a fake Cloudflare on this machine. The behavior has no
 * way to be pointed at another Cloudflare, so this calls its code directly.
 */

import { AppDeployment } from "../extensions/behaviors/_lib/deployment.ts";
import {
  type Command,
  type Run,
  run,
} from "../extensions/behaviors/_lib/commands.ts";
import type { BehaviorContext } from "../extensions/behaviors/_lib/context.ts";
import type { JsonRecord } from "../extensions/behaviors/_lib/schemas.ts";
import { startCloudflareServer } from "./cloudflare_server.ts";
import {
  check,
  exec,
  heading,
  note,
  POOL_TOKEN,
  ROOT,
  seconds,
  work,
} from "./harness.ts";

const APP_NAME = "proof-workers";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const API_TOKEN = `canary-api-${crypto.randomUUID()}`;
const MAX_WORKERS = 4;

/** What went wrong, or nothing. */
async function errorOf(attempt: Promise<object | boolean>): Promise<string> {
  try {
    await attempt;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function proveDeploy() {
  heading("Deploy and delete, with a fake Cloudflare");
  const { vars } = JSON.parse(
    await Deno.readTextFile(`${ROOT}app/wrangler.json`),
  );
  const version: string = vars.SWAMP_VERSION;

  // Answers for the deployed Worker with the variables that were uploaded.
  const app = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (request) => {
      const token = request.headers.get("Authorization");
      const worker = cloudflare.workers.get(APP_NAME);
      const value = (name: string) =>
        worker?.bindings.find((binding) => binding.name === name)?.text;
      if (token !== `Bearer ${value("POOL_TOKEN")}`) {
        return new Response("", { status: 401 });
      }
      return Response.json({
        protocol: 1,
        app: value("APP"),
        swampVersion: value("SWAMP_VERSION"),
        codexVersion: value("CODEX_VERSION"),
        claudeVersion: value("CLAUDE_VERSION"),
        maxWorkers: Number(value("MAX_WORKERS")),
        activeWorkers: 0,
      });
    },
  );
  const cloudflare = startCloudflareServer({
    accountId: ACCOUNT,
    apiToken: API_TOKEN,
    workerUrl: "",
    cert: await Deno.readTextFile(`${work}/cert.pem`),
    key: await Deno.readTextFile(`${work}/key.pem`),
  });

  const lines: string[] = [];
  const commands: Command[] = [];
  const configs: string[] = [];
  const recorded: Run = async (command, ctx) => {
    commands.push(command);
    if (command.args.includes("--secrets-file")) {
      configs.push(await Deno.readTextFile(`${command.cwd}/wrangler.json`));
    }
    return await run(command, ctx);
  };
  const baseEnv = {
    CLOUDFLARE_API_BASE_URL: cloudflare.apiUrl,
    CLOUDFLARE_CONTAINER_REGISTRY: cloudflare.registry,
    NODE_EXTRA_CA_CERTS: `${work}/cert.pem`,
  };
  const log = (message: string, values?: JsonRecord) => {
    lines.push(`${message} ${JSON.stringify(values ?? {})}`);
  };
  const context = (signal: AbortSignal, login: boolean): BehaviorContext => {
    const globalArgs: BehaviorContext["globalArgs"] = {
      appName: APP_NAME,
      token: POOL_TOKEN,
      url: `http://127.0.0.1:${app.addr.port}`,
      serveUrl: "wss://unused.example.com",
      tokenVault: "unused",
      timeoutMs: 30_000,
    };
    if (!login) {
      globalArgs.accountId = ACCOUNT;
      globalArgs.apiToken = API_TOKEN;
    }
    const unused = (): Promise<never> =>
      Promise.reject(new Error("The deploy proof does not use this."));
    return {
      globalArgs,
      definition: { id: "deploy-proof", name: "pool" },
      repoDir: ROOT,
      signal,
      logger: { info: log, warning: log },
      vaultService: {
        get: unused,
        delete: () => Promise.resolve(),
      },
      runModel: unused,
      queryData: unused,
      readModelData: unused,
      writeResource: unused,
      extensionFile: (path: string) => ROOT + path,
    };
  };
  const deployment = (signal = new AbortController().signal) =>
    new AppDeployment(context(signal, false), {
      run: recorded,
      apiUrl: cloudflare.apiUrl,
      env: baseEnv,
    });

  // Wrangler's own login, answered by a fake so no real login is read.
  const loginHome = `${work}/login-home`;
  await Deno.mkdir(loginHome);
  const loginRequests: string[] = [];
  const loginRun: Run = async (command, ctx) => {
    const wrangler = command.program === "node" &&
      command.args[0] === "node_modules/wrangler/bin/wrangler.js";
    if (wrangler && command.args[1] === "whoami") {
      loginRequests.push("whoami");
      return JSON.stringify({ accounts: [{ id: ACCOUNT }] });
    }
    if (
      wrangler && command.args[1] === "auth" && command.args[2] === "token"
    ) {
      loginRequests.push("auth token");
      return JSON.stringify({ type: "oauth", token: API_TOKEN });
    }
    return await recorded(command, ctx);
  };
  const realHome = Deno.env.get("HOME") ?? "";
  const dockerHome = Deno.env.get("DOCKER_CONFIG") ?? `${realHome}/.docker`;
  const loginDeployment = (signal = new AbortController().signal) =>
    new AppDeployment(context(signal, true), {
      run: loginRun,
      host: {
        args: [],
        env: (name) => {
          if (name === "HOME") return loginHome;
          // Docker still finds this machine's plugins and endpoint.
          if (name === "DOCKER_CONFIG") return dockerHome;
          return Deno.env.get(name) ?? undefined;
        },
      },
      apiUrl: cloudflare.apiUrl,
      // Real Wrangler still needs a token to reach the fake Cloudflare.
      env: { ...baseEnv, CLOUDFLARE_API_TOKEN: API_TOKEN },
    });
  const temporary = async () => {
    const root = Deno.env.get("TMPDIR") ?? "/tmp";
    return (await Array.fromAsync(Deno.readDir(root)))
      .map(({ name }) => name)
      .filter((name) => name.startsWith("swamp-worker-pool-"));
  };
  const before = await temporary();
  const options = { maxWorkers: MAX_WORKERS, swampVersion: version };

  try {
    let started = performance.now();
    const first = await deployment().deploy(options);
    const bindings = cloudflare.workers.get(APP_NAME)?.bindings ?? [];
    const applications = [...cloudflare.applications.values()];
    check(
      first.status === "deployed" && first.maxWorkers === MAX_WORKERS &&
        applications.length === 1 && cloudflare.tags.size === 1,
      `deploy makes one Worker, one container application, and one image in ${
        seconds(started)
      }`,
      [...cloudflare.tags.keys()],
    );
    for (const { method, path } of cloudflare.changes) {
      note(`${method} ${path.replace(ACCOUNT, "<account>")}`);
    }
    const holding = bindings
      .filter(({ text }) => text === POOL_TOKEN)
      .map(({ name, type }) => `${name}: ${type}`);
    check(
      holding.join() === "POOL_TOKEN: secret_text",
      "the pool token is a secret of the Worker, and nothing else has it",
      holding,
    );

    started = performance.now();
    await deployment().deploy(options);
    check(
      cloudflare.workers.size === 1 && cloudflare.applications.size === 1,
      `deploying again replaces the same Worker and application in ${
        seconds(started)
      }`,
    );

    // Building another version would download it, so this stops before that.
    const build = new AbortController();
    const other = deployment(build.signal);
    const stopped = errorOf(
      other.deploy({ ...options, swampVersion: "20200101.000000.0" }),
    );
    while (configs.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const changes = cloudflare.changes.length;
    started = performance.now();
    build.abort(new Error("canceled"));
    const reason = await stopped;
    const { stdout: processes } = await exec("ps", ["-axo", "pid=,command="]);
    const surviving = processes.split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("swamp-worker-pool-"));
    const late = cloudflare.changes.slice(changes);
    check(
      reason === "canceled" && late.length === 0 && surviving.length === 0,
      `canceling ends Wrangler and everything it started in ${
        seconds(started)
      }`,
      [
        `reason: ${reason}`,
        ...surviving.map((line) => `process: ${line}`),
        ...late.map(({ method, path }) => `change: ${method} ${path}`),
      ],
    );
    const image = JSON.parse(configs[2]).containers[0].images.worker;
    check(
      image.build_vars.SWAMP_IMAGE === "swampclub/swamp:20200101.000000.0",
      "another swampVersion builds the image from that version of swamp",
      JSON.stringify(image),
    );

    const deleted = await deployment().delete();
    const order = cloudflare.changes.slice(changes)
      .filter(({ method }) => method.startsWith("DELETE"))
      .map(({ method, path }) => `${method} ${path.split("/").at(-2)}`);
    check(
      deleted && cloudflare.workers.size === 0 &&
        cloudflare.applications.size === 0 && cloudflare.tags.size === 0 &&
        order[0]?.endsWith("applications") === true &&
        order.at(-1)?.endsWith("scripts") === true,
      "delete removes the application, the images, and last the Worker",
      order,
    );
    check(
      await deployment().delete() === false,
      "deleting again finds nothing to delete",
    );

    const loginDeployed = await loginDeployment().deploy(options);
    check(
      loginDeployed.status === "deployed" && cloudflare.workers.size === 1 &&
        cloudflare.applications.size === 1 &&
        loginRequests.join() === "whoami,auth token",
      "with no accountId or apiToken, deploy reads the fake Wrangler login's account and token",
      loginRequests,
    );
    const loginDeleted = await loginDeployment().delete();
    check(
      loginDeleted && cloudflare.workers.size === 0 &&
        cloudflare.applications.size === 0 && cloudflare.tags.size === 0 &&
        loginRequests.join() === "whoami,auth token,whoami,auth token",
      "delete uses the fake Wrangler login too",
      loginRequests,
    );

    cloudflare.workers.set(APP_NAME, {
      bindings: [{ type: "plain_text", name: "APP", text: "something else" }],
      classes: [],
    });
    const count = cloudflare.changes.length;
    const refusals = [
      await errorOf(deployment().deploy(options)),
      await errorOf(deployment().delete()),
    ];
    check(
      refusals.every((error) => error.includes("is not a pool app")) &&
        cloudflare.changes.length === count,
      "a Worker of something else with that name is neither replaced nor deleted",
      refusals,
    );

    const secrets = [API_TOKEN, POOL_TOKEN];
    const shown = [
      ...lines,
      ...configs,
      ...commands.flatMap(({ args }) => args),
    ];
    check(
      shown.length > 0 &&
        !shown.some((text) => secrets.some((secret) => text.includes(secret))),
      "no token is in an argument, the configuration, or the log",
    );
    const inherited = new Set(
      commands.flatMap(({ env }) => Object.keys(env)),
    );
    const left = (await temporary()).filter((name) => !before.includes(name));
    check(left.length === 0, "nothing is left on this machine", left);
    note(`Wrangler's environment: ${[...inherited].sort().join(", ")}`);
    check(
      cloudflare.unknown.length === 0,
      "the fake knew every call",
      cloudflare.unknown,
    );
  } finally {
    await cloudflare.stop();
    await app.shutdown();
    const { stdout } = await exec("docker", [
      "images",
      "--format",
      "{{.Repository}}:{{.Tag}}",
    ]);
    const images = stdout.split("\n").filter((name) =>
      name.includes(`${APP_NAME}-workercontainer`)
    );
    if (images.length > 0) await exec("docker", ["rmi", ...images]);
  }
}
