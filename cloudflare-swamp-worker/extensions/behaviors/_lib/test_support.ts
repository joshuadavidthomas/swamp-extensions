// SPDX-License-Identifier: MIT
/** Test doubles shared by the behavior and script tests. @module */
import type { z } from "npm:zod@4";
import { behavior } from "../pool.ts";
import type { Command, Run } from "./commands.ts";
import {
  type BehaviorContext,
  type Globals,
  type Host,
  type ModelCall,
  thisProcess as thisHost,
} from "./context.ts";
import { defaultOutside, type Outside } from "./deployment.ts";
import { CommandError } from "./errors.ts";
import {
  APP,
  type Info,
  type JsonRecord,
  type JsonValue,
  type LaunchState,
  PROTOCOL_VERSION,
  type WorkerState,
} from "./schemas.ts";

/** A test pool token: long enough for the behavior's schema. */
export const TOKEN = "test-pool-token-0123456789-abcdef";
/** A test Cloudflare account id. */
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
/** A test Cloudflare API token: long enough for the behavior's schema. */
export const API_TOKEN = "test-api-token-0123456789-abcdef";
/** A test token that Wrangler's login returns. */
export const LOGIN_TOKEN = "test-login-token-0123456789-abcdef";
/** A serve address the behavior accepts. */
export const SERVE_URL = "wss://swamp.example.com";
/** Versions the fake app and serve agree on. */
export const VERSIONS = {
  swampVersion: "1.2.3",
  codexVersion: "4.5.6",
  claudeVersion: "7.8.9",
};
/** Path of the extension package on disk. */
export const ROOT = new URL("../../../", import.meta.url).pathname;

/** Build a reply as the app does. */
export function appReply(
  body: JsonRecord,
  status = 200,
  protocol = PROTOCOL_VERSION,
): Response {
  return Response.json({ protocol, ...body }, { status });
}

/** Build a failure as the app does. */
export const appError = (status: number, code: string, message = code) =>
  appReply({ error: { code, message } }, status);

/** One request the fake app received. */
export interface AppCall {
  method: string;
  path: string;
  token: string | null;
  body: JsonRecord | undefined;
}

/** Answers a request instead of the app, or lets it through with nothing. */
export type Fault = (
  call: AppCall,
) => Response | undefined | Promise<Response | undefined>;

/** An app on a local port that stores launches and hands out no secrets. */
export class FakePoolApp implements AsyncDisposable {
  readonly token: string;
  readonly calls: AppCall[] = [];
  readonly faults: Fault[] = [];
  readonly launches = new Map<string, LaunchState>();
  /** Bodies of the first PUT for each launch, including its tokens. */
  readonly requests = new Map<string, JsonRecord>();
  /** Whose workers serve reports; undefined means all running workers. */
  workerVersion: string | undefined;
  connected = true;
  readonly info: Info;
  readonly #server: Deno.HttpServer<Deno.NetAddr>;

  constructor(options: { token?: string; info?: Partial<Info> } = {}) {
    this.token = options.token ?? TOKEN;
    this.info = {
      app: APP,
      ...VERSIONS,
      maxWorkers: 5,
      activeWorkers: 0,
      ...options.info,
    };
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#answer(request),
    );
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}`;
  }

  /** Received requests with this method. */
  count(method: string, pathStart = ""): number {
    return this.calls.filter((call) =>
      call.method === method && call.path.startsWith(pathStart)
    ).length;
  }

  /** Records for serve's workers, as queryData returns them. */
  workerRecords(): { attributes?: unknown }[] {
    if (!this.connected) return [];
    return [...this.launches.values()].filter((launch) => !launch.over)
      .flatMap((launch) =>
        launch.workers.filter((worker) => worker.state !== "ended").map((
          worker,
        ) => ({
          attributes: {
            tokenName: worker.id,
            status: "idle",
            swampVersion: this.workerVersion ?? this.info.swampVersion,
          },
        }))
      );
  }

  /** Mark one worker of a launch as ended, as Cloudflare would. */
  endWorker(
    launchId: string,
    index: number,
    patch: Partial<WorkerState> = {},
  ): void {
    const launch = this.launches.get(launchId);
    const worker = launch?.workers[index];
    if (!launch || !worker) throw new Error(`No worker ${launchId}[${index}].`);
    launch.workers[index] = {
      ...worker,
      state: "ended",
      endedAt: new Date().toISOString(),
      ...patch,
    };
  }

  #activeWorkers(): number {
    return [...this.launches.values()].filter((launch) => !launch.over)
      .reduce(
        (count, launch) =>
          count +
          launch.workers.filter((worker) => worker.state !== "ended").length,
        0,
      );
  }

  async #answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const call: AppCall = {
      method: request.method,
      path: url.pathname + url.search,
      token: request.headers.get("Authorization"),
      body: text ? JSON.parse(text) as JsonRecord : undefined,
    };
    this.calls.push(call);
    const fault = await this.faults.shift()?.(call);
    if (fault) return fault;
    if (call.token !== `Bearer ${this.token}`) {
      return appError(401, "unauthorized", "A valid bearer token is needed.");
    }
    if (url.pathname === "/v1/info") {
      return appReply({
        ...this.info,
        activeWorkers: this.#activeWorkers(),
      });
    }
    if (url.pathname === "/v1/launches") {
      return appReply({ launches: [...this.launches.values()] });
    }
    const [, id] = /^\/v1\/launches\/([^/]+)$/.exec(url.pathname) ?? [];
    if (id === undefined) return appError(404, "route_not_found");
    if (request.method === "GET") {
      const launch = this.launches.get(id);
      return launch
        ? appReply({ launch })
        : appError(404, "launch_not_found", "No launch has this id.");
    }
    if (request.method === "PUT") {
      const existing = this.launches.get(id);
      if (existing) return appReply({ launch: existing });
      const body = call.body ?? {};
      const spec = body.spec as LaunchState["spec"];
      const workers = (body.workers as { id: string }[] | undefined) ?? [];
      this.requests.set(id, body);
      const launch: LaunchState = {
        id,
        spec,
        createdAt: new Date().toISOString(),
        over: false,
        workers: workers.map(({ id }) => ({ id, state: "running" })),
      };
      this.launches.set(id, launch);
      return appReply({ launch }, 201);
    }
    if (request.method === "DELETE") {
      const launch = this.launches.get(id);
      if (!launch) return appError(404, "launch_not_found");
      launch.over = true;
      launch.workers = launch.workers.map((worker) =>
        worker.state === "ended" ? worker : {
          ...worker,
          state: "ended",
          reason: "stopped",
          endedAt: new Date().toISOString(),
        }
      );
      return appReply({ launch });
    }
    return appError(405, "method_not_allowed");
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#server.shutdown();
  }
}

/** One request the fake Cloudflare API received. */
export interface CloudflareCall {
  method: string;
  path: string;
  authorization: string | null;
}

interface WorkerBindings {
  bindings: { type: string; name?: string; text?: string }[];
}

type ContainerApplication = {
  id: string;
  name: string;
  durable_objects: { namespace_id: string };
};

/** A small fake of the Cloudflare API calls `_lib/cloudflare.ts` makes. */
export class FakeCloudflare implements AsyncDisposable {
  readonly accountId: string;
  readonly apiToken: string;
  readonly workers = new Map<string, WorkerBindings>();
  readonly namespaces = new Map<string, { script: string }>();
  readonly applications = new Map<string, ContainerApplication>();
  readonly calls: CloudflareCall[] = [];
  readonly faults: Fault[] = [];
  readonly unknown: string[] = [];
  readonly #server: Deno.HttpServer<Deno.NetAddr>;

  constructor(options: { accountId?: string; apiToken?: string } = {}) {
    this.accountId = options.accountId ?? ACCOUNT;
    this.apiToken = options.apiToken ?? API_TOKEN;
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#answer(request),
    );
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.#server.addr.port}/client/v4`;
  }

  /** Make a Worker that this extension owns. */
  addOwnedWorker(name: string): void {
    this.workers.set(name, {
      bindings: [{ type: "plain_text", name: "APP", text: APP }],
    });
  }

  /** Make a Worker with bindings of something else. */
  addForeignWorker(name: string): void {
    this.workers.set(name, {
      bindings: [{ type: "plain_text", name: "APP", text: "someone-else" }],
    });
  }

  /** Add the container application and Durable Object namespace of a Worker. */
  addContainer(appName: string, containerName = `${appName}-workercontainer`) {
    const namespace = `ns-${appName}`;
    this.namespaces.set(namespace, { script: appName });
    const id = `app-${appName}`;
    this.applications.set(id, {
      id,
      name: containerName,
      durable_objects: { namespace_id: namespace },
    });
    return id;
  }

  /** Record what a deploy would have uploaded. */
  deployWorker(
    appName: string,
    bindings: WorkerBindings["bindings"],
    containerName: string,
  ): void {
    this.workers.set(appName, { bindings });
    this.addContainer(appName, containerName);
  }

  /** Calls of one method, for checking order and targets. */
  called(method: string): CloudflareCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  async #answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace("/client/v4", "");
    const call: CloudflareCall = {
      method: request.method,
      path,
      authorization: request.headers.get("Authorization"),
    };
    this.calls.push(call);
    const fault = await this.faults.shift()?.({
      method: call.method,
      path,
      token: call.authorization,
      body: undefined,
    });
    if (fault) return fault;
    const ok = (result: JsonValue) =>
      Response.json({ success: true, errors: [], result });
    const fail = (status: number, code: number, message: string) =>
      Response.json(
        { success: false, errors: [{ code, message }] },
        { status },
      );
    if (call.authorization !== `Bearer ${this.apiToken}`) {
      return fail(403, 10000, "Authentication error");
    }
    const prefix = `/accounts/${this.accountId}`;
    if (!path.startsWith(prefix)) {
      this.unknown.push(`${call.method} ${path}`);
      return fail(404, 7003, `The fake has no ${call.method} ${path}`);
    }
    const segments = path.slice(prefix.length).split("/").filter(Boolean);
    const [area, kind, name, ...rest] = segments;
    if (call.method === "GET" && area === "workers" && kind === "scripts") {
      const worker = this.workers.get(name);
      if (!worker) return fail(404, 10007, "This Worker does not exist");
      if (rest.join("/") === "settings") {
        return ok({ bindings: worker.bindings });
      }
    }
    if (
      call.method === "GET" && area === "workers" &&
      kind === "durable_objects" &&
      name === "namespaces"
    ) {
      return ok(
        [...this.namespaces].map(([id, { script }]) => ({ id, script })),
      );
    }
    if (
      call.method === "GET" && area === "containers" && kind === "applications"
    ) {
      if (!name) return ok([...this.applications.values()]);
    }
    if (
      call.method === "DELETE" && area === "containers" &&
      kind === "applications" && name
    ) {
      return this.applications.delete(name)
        ? ok({})
        : fail(404, 1000, "APPLICATION_NOT_FOUND");
    }
    if (
      call.method === "DELETE" && area === "workers" && kind === "scripts" &&
      name
    ) {
      if (!this.workers.delete(name)) {
        return fail(404, 10007, "This Worker does not exist");
      }
      for (const [id, namespace] of this.namespaces) {
        if (namespace.script === name) this.namespaces.delete(id);
      }
      return ok(null);
    }
    this.unknown.push(`${call.method} ${path}`);
    return fail(404, 7003, `The fake has no ${call.method} ${path}`);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#server.shutdown();
  }
}

/** One command the fake runner saw. */
export interface RecordedCommand {
  program: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  secrets: string[];
  log: boolean;
}

/** A delete error for the fake image list to throw. */
export interface ImageFault {
  message: string;
  /** The image is already gone from the fake's list too. */
  gone?: boolean;
}

/** A stand-in for every program deploy and delete run. */
export class FakeCommands {
  readonly commands: RecordedCommand[] = [];
  /** Images in the fake registry: `name:tag` to digest. */
  readonly images = new Map<string, string>();
  readonly imageFaults: ImageFault[] = [];
  readonly deletedImages: string[] = [];
  readonly secretsFiles: JsonRecord[] = [];
  readonly secretsFileModes: number[] = [];
  readonly configs: string[] = [];
  workerUrl = "https://app.example.com";
  versionId = "version-1";
  nodeVersion = "v22.19.0";
  /** What `wrangler auth token --json` says it signs in with. */
  loginToken = LOGIN_TOKEN;
  /** Accounts that `wrangler whoami --json` lists. */
  loginAccounts: string[] = [ACCOUNT];

  constructor(private readonly cloudflare?: FakeCloudflare) {}

  addImage(name: string, tag: string, digest: string): void {
    this.images.set(`${name}:${tag}`, digest);
  }

  readonly run: Run = (command: Command, _ctx: BehaviorContext) => {
    const snapshot: RecordedCommand = {
      program: command.program,
      args: [...command.args],
      cwd: command.cwd,
      env: { ...command.env },
      secrets: [...command.secrets ?? []].filter((s): s is string =>
        s !== undefined
      ),
      log: command.log ?? false,
    };
    this.commands.push(snapshot);
    return this.#answer(snapshot);
  };

  async #answer(command: Command): Promise<string> {
    if (command.program === "node" && command.args[0] === "--version") {
      return `${this.nodeVersion}\n`;
    }
    if (command.program === "npm") return "";
    if (command.program === "docker") {
      return command.args[0] === "context"
        ? "unix:///var/run/docker.sock\n"
        : "ok\n";
    }
    if (
      command.program === "node" &&
      command.args[0] === "node_modules/wrangler/bin/wrangler.js"
    ) {
      return await this.#wrangler(command.args.slice(1), command);
    }
    throw new CommandError(`fake runner has no answer for ${command.program}`);
  }

  #listImages(): { name: string; tags: string[] }[] {
    const byName = new Map<string, Map<string, string[]>>();
    for (const [reference, digest] of this.images) {
      const at = reference.lastIndexOf(":");
      const name = reference.slice(0, at);
      const tag = reference.slice(at + 1);
      const digests = byName.get(name) ?? new Map<string, string[]>();
      digests.set(digest, [...digests.get(digest) ?? [], tag]);
      byName.set(name, digests);
    }
    return [...byName].flatMap(([name, digests]) =>
      [...digests.values()].map((tags) => ({ name, tags }))
    );
  }

  async #wrangler(args: string[], command: Command): Promise<string> {
    if (args[0] === "auth" && args[1] === "token") {
      if (!args.includes("--json")) {
        throw new CommandError("fake auth token needs --json");
      }
      return JSON.stringify({ type: "oauth", token: this.loginToken });
    }
    if (args[0] === "whoami") {
      if (!args.includes("--json")) {
        throw new CommandError("fake whoami needs --json");
      }
      return JSON.stringify({
        accounts: this.loginAccounts.map((id) => ({ id })),
      });
    }
    if (args[0] === "deploy") {
      const at = args.indexOf("--secrets-file");
      const secretsPath = at >= 0 ? args[at + 1] : undefined;
      let secrets: JsonRecord = {};
      if (secretsPath) {
        const text = await Deno.readTextFile(secretsPath);
        secrets = JSON.parse(text) as JsonRecord;
        this.secretsFiles.push(secrets);
        this.secretsFileModes.push((await Deno.stat(secretsPath)).mode ?? 0);
      }
      const configText = await Deno.readTextFile(
        `${command.cwd}/wrangler.json`,
      );
      this.configs.push(configText);
      const config = JSON.parse(configText) as {
        name: string;
        vars: Record<string, string>;
        containers: { name: string }[];
      };
      const bindings = [
        ...Object.entries(config.vars).map(([name, text]) => ({
          type: "plain_text",
          name,
          text,
        })),
        ...Object.entries(secrets).map(([name, text]) => ({
          type: "secret_text",
          name,
          text: String(text),
        })),
      ];
      this.cloudflare?.deployWorker(
        config.name,
        bindings,
        config.containers[0]?.name ?? `${config.name}-workercontainer`,
      );
      const output = command.env.WRANGLER_OUTPUT_FILE_PATH;
      if (!output) throw new CommandError("no WRANGLER_OUTPUT_FILE_PATH");
      await Deno.writeTextFile(
        output,
        JSON.stringify({
          type: "deploy",
          version_id: this.versionId,
          targets: [this.workerUrl],
        }) + "\n",
      );
      return "";
    }
    if (
      args[0] === "containers" && args[1] === "images" && args[2] === "list"
    ) {
      return JSON.stringify(this.#listImages());
    }
    if (
      args[0] === "containers" && args[1] === "images" && args[2] === "delete"
    ) {
      const reference = args[3];
      const fault = this.imageFaults.shift();
      if (fault) {
        if (fault.gone) this.#forgetImage(reference);
        throw new CommandError(
          `wrangler containers images delete ${reference} failed with exit code 1: ${fault.message}`,
        );
      }
      if (!this.images.has(reference)) {
        throw new CommandError(
          `wrangler containers images delete ${reference} failed with exit code 1: 404 Not Found`,
        );
      }
      this.#forgetImage(reference);
      this.deletedImages.push(reference);
      return "";
    }
    throw new CommandError(`fake runner has no answer for wrangler ${args}`);
  }

  /** Delete a tag and every tag that has its digest. */
  #forgetImage(reference: string): void {
    const digest = this.images.get(reference);
    if (digest === undefined) return;
    for (const [key, value] of this.images) {
      if (value === digest) this.images.delete(key);
    }
  }
}

/** Data that outlives one method call, as a Swamp repository does. */
export class Store {
  writes: { spec: string; name: string; data: JsonRecord }[] = [];
  readonly vault = new Map<string, string>();
  readonly modelCalls: ModelCall[] = [];
  readonly logs: string[] = [];
  readonly logLines: {
    level: string;
    message: string;
    properties?: JsonRecord;
  }[] = [];
  readonly minted: Record<string, string> = {};
  readonly allSecrets: string[] = [];
  #mintCount = 0;
  /** Answer for `queryData`, such as a fake app's worker records. */
  query: () => { attributes?: unknown }[] = () => [];

  /** Go back to what is stored now: what a killed process leaves. */
  beforeKill(): () => void {
    const committed = [...this.writes];
    return () => {
      this.writes = committed;
    };
  }

  /** Forget every token, as a new serve process without them would. */
  forgetTokens(): void {
    this.vault.clear();
    for (const key of Object.keys(this.minted)) delete this.minted[key];
  }

  /** Latest data of one resource. */
  latest(name: string): JsonRecord | undefined {
    return this.writes.findLast((write) => write.name === name)?.data;
  }

  /** Values of every token that was ever minted. */
  secrets(): string[] {
    return [...this.allSecrets];
  }

  /** The context a new Swamp process would give a method. */
  context(
    globals: Partial<Globals>,
    options: { signal?: AbortSignal; repoDir?: string } = {},
  ): BehaviorContext & { logs: string[] } {
    const globalArgs = behavior.globalArguments.parse({
      token: TOKEN,
      serveUrl: SERVE_URL,
      ...globals,
    }) as Globals;
    const log = (
      level: string,
      message: string,
      properties?: JsonRecord,
    ) => {
      const text = message.replace(
        /\{([a-zA-Z0-9_]+)\}/g,
        (whole, key: string) =>
          key in (properties ?? {}) ? String(properties![key]) : whole,
      );
      this.logs.push(text);
      this.logLines.push({ level, message, properties });
    };
    return {
      globalArgs,
      definition: { id: "definition-1", name: "pool" },
      repoDir: options.repoDir ?? ROOT,
      signal: options.signal ?? new AbortController().signal,
      logs: this.logs,
      logger: {
        info: (message, properties) => log("info", message, properties),
        warning: (message, properties) => log("warning", message, properties),
      },
      vaultService: {
        get: (vault, key) => {
          const value = this.vault.get(`${vault}/${key}`);
          return value === undefined
            ? Promise.reject(new Error(`No vault secret ${key}.`))
            : Promise.resolve(value);
        },
        delete: (vault, key) => {
          this.vault.delete(`${vault}/${key}`);
          return Promise.resolve();
        },
      },
      runModel: (call) => {
        this.modelCalls.push(call);
        const definition = call.name ?? call.definition ?? "";
        if (call.method === "revoke") {
          if (!(definition in this.minted)) {
            return Promise.resolve({
              ok: false as const,
              error: { message: `Token "${definition}" not found.` },
            });
          }
          delete this.minted[definition];
          return Promise.resolve({ ok: true as const });
        }
        if (call.method !== "mint") {
          return Promise.resolve({
            ok: false as const,
            error: { message: `Unknown method ${call.method}.` },
          });
        }
        const vault = String(call.arguments?.vaultName ?? "");
        const key = call.modelType === "swamp/enrollment-token"
          ? `worker-token-${definition}`
          : `server-token-${definition}`;
        const secret = `secret-${++this.#mintCount}-${
          crypto.randomUUID().slice(0, 8)
        }`;
        this.vault.set(`${vault}/${key}`, secret);
        this.minted[definition] = secret;
        this.allSecrets.push(secret);
        return Promise.resolve({ ok: true as const });
      },
      queryData: () => Promise.resolve(this.query()),
      readModelData: (_behavior, spec) => {
        const names = new Set(
          this.writes.filter((write) => write.spec === spec)
            .map(({ name }) => name),
        );
        return Promise.resolve(
          [...names].map((name) => ({ attributes: this.latest(name) })),
        );
      },
      writeResource: (spec, name, data) => {
        const { schema } = behavior
          .resources[spec as keyof typeof behavior.resources];
        const stored = JSON.parse(JSON.stringify(schema.parse(data)));
        this.writes.push({ spec, name, data: stored });
        return Promise.resolve({ name, version: this.writes.length });
      },
      extensionFile: (path) => `${ROOT}${path}`,
    };
  }
}

/** Replace the deployment's default outside for one test. */
export async function withOutside<T>(
  outside: Partial<Outside>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Outside = {
    run: defaultOutside.run,
    host: defaultOutside.host,
    apiUrl: defaultOutside.apiUrl,
    env: { ...defaultOutside.env },
  };
  Object.assign(defaultOutside, outside);
  try {
    return await fn();
  } finally {
    defaultOutside.run = saved.run;
    defaultOutside.host = saved.host;
    defaultOutside.apiUrl = saved.apiUrl;
    defaultOutside.env = saved.env;
  }
}

/** A host that knows only the environment it is given. */
export function fakeHost(
  env: Record<string, string | undefined>,
): Host {
  return {
    args: ["serve"],
    env: (name) => env[name],
  };
}

/** Run `fn` as `swamp serve` would, with the given process arguments. */
export async function asServe<T>(
  options:
    | {
      args?: readonly string[];
      version?: string | null;
      allow?: string | null;
    }
    | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const host = thisHost;
  const oldArgs = host.args;
  const oldVersion = Deno.env.get("SWAMP_BUILD_VERSION");
  const oldAllow = Deno.env.get("SWAMP_DISPATCH_ENV_ALLOW");
  const set = (name: string, value: string | null | undefined) => {
    if (value === null) Deno.env.delete(name);
    else if (value !== undefined) Deno.env.set(name, value);
  };
  (host as { args: readonly string[] }).args = options?.args ?? ["serve"];
  set(
    "SWAMP_BUILD_VERSION",
    options?.version === undefined ? VERSIONS.swampVersion : options.version,
  );
  set(
    "SWAMP_DISPATCH_ENV_ALLOW",
    options?.allow === undefined ? "" : options.allow,
  );
  try {
    return await fn();
  } finally {
    (host as { args: readonly string[] }).args = oldArgs;
    if (oldVersion === undefined) Deno.env.delete("SWAMP_BUILD_VERSION");
    else Deno.env.set("SWAMP_BUILD_VERSION", oldVersion);
    if (oldAllow === undefined) Deno.env.delete("SWAMP_DISPATCH_ENV_ALLOW");
    else Deno.env.set("SWAMP_DISPATCH_ENV_ALLOW", oldAllow);
  }
}

const { deploy, launch, stop, status, delete: remove } = behavior.methods;

/** Parse arguments as Swamp does, then call the method. */
export const call = {
  deploy: (
    args: z.input<typeof deploy.arguments>,
    ctx: BehaviorContext,
  ) => deploy.execute(deploy.arguments.parse(args), ctx),
  launch: (
    args: z.input<typeof launch.arguments>,
    ctx: BehaviorContext,
  ) => launch.execute(launch.arguments.parse(args), ctx),
  stop: (
    args: z.input<typeof stop.arguments>,
    ctx: BehaviorContext,
  ) => stop.execute(stop.arguments.parse(args), ctx),
  status: (
    args: z.input<typeof status.arguments>,
    ctx: BehaviorContext,
  ) => status.execute(status.arguments.parse(args), ctx),
  delete: (
    args: z.input<typeof remove.arguments>,
    ctx: BehaviorContext,
  ) => remove.execute(remove.arguments.parse(args), ctx),
};
