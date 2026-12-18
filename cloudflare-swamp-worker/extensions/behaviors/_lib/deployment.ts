// SPDX-License-Identifier: MIT
/**
 * Deploys the app and its image with a pinned Wrangler, and removes them.
 *
 * Wrangler runs in a temporary copy of the app. It uses its own login unless
 * apiToken is given; Docker credentials are kept in the temporary directory.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { AppClient } from "./client.ts";
import { CLOUDFLARE_API, CloudflareClient } from "./cloudflare.ts";
import { type Command, type Run, run } from "./commands.ts";
import { type BehaviorContext, type Host, thisProcess } from "./context.ts";
import { CommandError, PoolError, UnavailableError } from "./errors.ts";
import { pause } from "./pause.ts";
import {
  APP,
  type Deployment,
  type Info,
  type JsonRecord,
  type JsonValue,
} from "./schemas.ts";

/** npm's files, which ship together in `app/packages.json`. */
export const NPM_FILES = [
  "package.json",
  "package-lock.json",
] as const;

/** Every other file that `deploy` needs, as the manifest ships it. */
export const APP_FILES = [
  "app/src/auth.ts",
  "app/src/env.d.ts",
  "app/src/exits.ts",
  "app/src/index.ts",
  "app/src/pool.ts",
  "app/src/protocol.ts",
  "app/src/worker.ts",
  "app/tsconfig.json",
  "app/wrangler.json",
];
/** The image's build context. */
export const IMAGE_FILES = [
  "image/Dockerfile",
  "image/agent-launcher",
  "image/check-isolation",
  "image/claude.json",
  "image/codex.toml",
  "image/entrypoint",
  "image/run-as-agent",
  "image/sudoers",
];

/** How long a new version may take to answer at its address. */
const ROLLOUT_MS = 120_000;
const MIN_NODE = [22, 19];

/** What tests and the proof put in place of Cloudflare. */
export interface Outside {
  run: Run;
  host: Host;
  apiUrl: string;
  /** More environment for Wrangler. */
  env: Record<string, string>;
}

/** What deploy and delete use unless a caller provides its own. */
export const defaultOutside: Outside = {
  run,
  host: thisProcess,
  apiUrl: CLOUDFLARE_API,
  env: {},
};

const ConfigSchema = z.looseObject({
  containers: z.tuple([z.looseObject({})]),
  vars: z.looseObject({
    SWAMP_VERSION: z.string(),
    CODEX_VERSION: z.string(),
    CLAUDE_VERSION: z.string(),
  }),
});

const PackedSchema = z.record(z.string(), z.json());

/** The lines of Wrangler's output file that matter here. */
const OutputSchema = z.object({
  type: z.literal("deploy"),
  version_id: z.string().nullish(),
  targets: z.array(z.string()).nullish(),
});

const ImagesSchema = z.array(
  z.object({ name: z.string(), tags: z.array(z.string()) }),
);

/** What `wrangler auth token --json` says it signs in with. */
const AuthSchema = z.union([
  z.object({ type: z.enum(["api_token", "oauth"]), token: z.string() }),
  z.object({ type: z.literal("api_key"), key: z.string(), email: z.string() }),
]);
const WhoamiSchema = z.looseObject({
  accounts: z.array(z.looseObject({ id: z.string() })),
});

/** The operator's login configuration and network settings for Wrangler. */
const LOGIN_ENV = [
  ...["HOME", "USER", "LOGNAME", "LANG", "LC_ALL"],
  ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "WRANGLER_HOME"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["CLOUDFLARE_API_BASE_URL", "CLOUDFLARE_CONTAINER_REGISTRY"],
  ...["CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"],
] as const;

/** How to authenticate to Cloudflare. */
type Auth =
  | { type: "token"; token: string }
  | { type: "key"; key: string; email: string };

/** One account and the credentials for it. */
interface Account {
  accountId: string;
  auth: Auth;
  /** `apiToken` was given on the behavior, not taken from Wrangler's login. */
  given: boolean;
}

interface Connection {
  account: Account;
  api: CloudflareClient;
  /** Wrangler's temporary workshop, when the login was needed to resolve. */
  workshop?: Workshop;
}

const authSecrets = (auth: Auth): string[] =>
  auth.type === "token" ? [auth.token] : [auth.key];

function parseWranglerJson(stdout: string): JsonValue | undefined {
  const start = stdout.search(/^[[{]/m);
  if (start < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

/** The container application's name, which its images' names start with. */
export const containerName = (appName: string): string =>
  `${appName}-workercontainer`;

/** What to deploy. */
export interface DeployOptions {
  maxWorkers: number;
  /** Swamp version of the worker; defaults to that of this process. */
  swampVersion?: string;
}

/** One app in one Cloudflare account. */
export class AppDeployment {
  readonly #outside: Outside;
  #connection: Promise<Connection> | undefined;

  constructor(
    private readonly ctx: BehaviorContext,
    outside: Partial<Outside> = {},
  ) {
    this.#outside = { ...defaultOutside, ...outside };
  }

  /** Resolve credentials and the account before touching anything else. */
  async ready(): Promise<void> {
    await this.#connect();
  }

  /** Dispose any temporary Wrangler workshop created to read the login. */
  async close(): Promise<void> {
    const connection = this.#connection;
    this.#connection = undefined;
    const resolved = await connection?.catch(() => undefined);
    if (resolved?.workshop) {
      await resolved.workshop[Symbol.asyncDispose]();
    }
  }

  #connect(): Promise<Connection> {
    if (!this.#connection) {
      this.#connection = this.#establish().catch((error) => {
        this.#connection = undefined;
        throw error;
      });
    }
    return this.#connection;
  }

  async #establish(): Promise<Connection> {
    const { accountId: givenId, apiToken: givenToken } = this.ctx.globalArgs;
    const host = this.#outside.host;
    const hostId = host.env("CLOUDFLARE_ACCOUNT_ID") || undefined;
    const knownId = givenId ?? hostId;
    if (givenToken && knownId) {
      const account: Account = {
        accountId: knownId,
        auth: { type: "token", token: givenToken },
        given: true,
      };
      return { account, api: this.#client(account) };
    }
    const workshop = new Workshop(
      this.ctx,
      this.#outside,
      await Deno.makeTempDir({ prefix: "swamp-worker-pool-" }),
    );
    try {
      await workshop.prepare();
      const accountId = knownId ?? await workshop.loginAccount();
      const auth: Auth = givenToken
        ? { type: "token", token: givenToken }
        : await workshop.authToken();
      const account: Account = {
        accountId,
        auth,
        given: givenToken !== undefined,
      };
      return { account, api: this.#client(account), workshop };
    } catch (error) {
      await workshop[Symbol.asyncDispose]();
      throw error;
    }
  }

  #client(account: Account): CloudflareClient {
    return new CloudflareClient({
      baseUrl: this.#outside.apiUrl,
      accountId: account.accountId,
      timeoutMs: this.ctx.globalArgs.timeoutMs,
      signal: this.ctx.signal,
      ...(account.auth.type === "token"
        ? { apiToken: account.auth.token }
        : { apiKey: { key: account.auth.key, email: account.auth.email } }),
    });
  }

  /** Refuse to touch a Worker that is not a pool app. */
  async #owned(api: CloudflareClient): Promise<boolean> {
    const { appName } = this.ctx.globalArgs;
    const ownership = await api.ownership(appName);
    if (ownership === "foreign") {
      throw new PoolError(
        `The account has a Worker called "${appName}" that is not a pool app. Choose another appName.`,
      );
    }
    return ownership === "ours";
  }

  /** Build and push the image, deploy the Worker, and wait until it answers. */
  async deploy(
    {
      maxWorkers,
      swampVersion = this.#outside.host.env("SWAMP_BUILD_VERSION"),
    }: DeployOptions,
  ): Promise<Omit<Deployment, "updatedAt">> {
    const { appName, token } = this.ctx.globalArgs;
    if (!swampVersion) {
      throw new PoolError("Cannot tell serve's version. Give swampVersion.");
    }
    const connection = await this.#connect();
    let own: Workshop | undefined;
    try {
      await this.#owned(connection.api);
      const workshop = connection.workshop ?? (own = await this.#workshop());
      await workshop.docker();
      const config = ConfigSchema.parse(
        JSON.parse(await Deno.readTextFile(`${workshop.app}/wrangler.json`)),
      );
      const { vars } = config;
      await Deno.writeTextFile(
        `${workshop.app}/wrangler.json`,
        JSON.stringify(
          configure(config, { appName, maxWorkers, swampVersion }),
        ),
      );
      const secrets = `${workshop.root}/secrets.json`;
      await Deno.writeTextFile(secrets, JSON.stringify({ POOL_TOKEN: token }), {
        mode: 0o600,
      });
      await workshop.wrangler(
        [
          "deploy",
          "--config",
          "wrangler.json",
          "--secrets-file",
          secrets,
          "--strict",
        ],
        connection.account,
        { log: true },
      );
      const { url, versionId } = await workshop.deployed();
      const wanted = {
        swampVersion,
        codexVersion: vars.CODEX_VERSION,
        claudeVersion: vars.CLAUDE_VERSION,
        maxWorkers,
      };
      await this.#answers(this.ctx.globalArgs.url ?? url, wanted);
      return { appName, url, status: "deployed", versionId, ...wanted };
    } finally {
      if (own) await own[Symbol.asyncDispose]();
      await this.close();
    }
  }

  /** Wait until the new version answers: a new address takes a moment. */
  async #answers(url: string, wanted: Partial<Info>): Promise<void> {
    const { token, timeoutMs } = this.ctx.globalArgs;
    const { signal } = this.ctx;
    const client = new AppClient({ url, token, timeoutMs, signal });
    const deadline = Date.now() + ROLLOUT_MS;
    const keys = Object.keys(wanted) as (keyof Info)[];
    let problem = "an older version still answers";
    while (Date.now() < deadline) {
      try {
        const info = await client.info();
        if (keys.every((key) => info[key] === wanted[key])) return;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof PoolError)) throw error;
        problem = error.message;
      }
      await pause(2_000, signal);
    }
    throw new UnavailableError(
      `The app was deployed, but ${url} does not answer as it should: ${problem}`,
    );
  }

  /**
   * Delete the container application, the images, and then the Worker. The
   * Worker says whose all of it is, so it goes last, and a second call can
   * finish what a killed one began. Returns whether there was an app.
   */
  async delete(): Promise<boolean> {
    const { appName } = this.ctx.globalArgs;
    const { logger } = this.ctx;
    const connection = await this.#connect();
    let own: Workshop | undefined;
    try {
      const { api, account } = connection;
      if (!await this.#owned(api)) return false;
      for (const { id, name } of await api.applications(appName)) {
        await api.deleteApplication(id);
        logger.info("Deleted the container application {name}", { name });
      }
      const workshop = connection.workshop ?? (own = await this.#workshop());
      const listImages = async () =>
        ImagesSchema.parse(
          JSON.parse(
            await workshop.wrangler([
              "containers",
              "images",
              "list",
              "--json",
            ], account),
          ),
        ).filter(({ name }) => name === `${containerName(appName)}-worker`);
      const attempted = new Set<string>();
      for (;;) {
        // List again after each deletion, since one tag's deletion may take
        // another tag with the same digest away too.
        const image = (await listImages()).find(({ name, tags }) =>
          tags.some((tag) => !attempted.has(`${name}:${tag}`))
        );
        if (!image) break;
        const reference = `${image.name}:${
          image.tags.find((tag) => !attempted.has(`${image.name}:${tag}`))
        }`;
        try {
          await workshop.wrangler([
            "containers",
            "images",
            "delete",
            reference,
            "--skip-confirmation",
          ], account);
        } catch (error) {
          // A tag that was listed but is already gone counts as deleted.
          if (
            !(error instanceof CommandError) ||
            !/\b404\b|not found/i.test(error.message)
          ) {
            throw error;
          }
        }
        attempted.add(reference);
        logger.info("Deleted the image {name}:{tag}", {
          name: image.name,
          tag: reference.slice(image.name.length + 1),
        });
      }
      await api.deleteWorker(appName);
      logger.info("Deleted the Worker {name}", { name: appName });
      return true;
    } finally {
      if (own) await own[Symbol.asyncDispose]();
      await this.close();
    }
  }

  /** A temporary copy of the app, with Wrangler installed. */
  async #workshop(): Promise<Workshop> {
    const workshop = new Workshop(
      this.ctx,
      this.#outside,
      await Deno.makeTempDir({ prefix: "swamp-worker-pool-" }),
    );
    try {
      await workshop.prepare();
      return workshop;
    } catch (error) {
      await workshop[Symbol.asyncDispose]();
      throw error;
    }
  }
}

/** The Wrangler configuration of one deployment. */
export function configure(
  config: z.output<typeof ConfigSchema>,
  { appName, maxWorkers, swampVersion }: {
    appName: string;
    maxWorkers: number;
    swampVersion: string;
  },
): JsonRecord {
  const [container] = config.containers;
  const image: JsonRecord = { dockerfile: "../image/Dockerfile" };
  // The Dockerfile pins the image of the version this extension was made with.
  if (swampVersion !== config.vars.SWAMP_VERSION) {
    image.build_vars = { SWAMP_IMAGE: `swampclub/swamp:${swampVersion}` };
  }
  return {
    ...config,
    name: appName,
    vars: {
      ...config.vars,
      APP,
      SWAMP_VERSION: swampVersion,
      MAX_WORKERS: String(maxWorkers),
    },
    containers: [{
      ...container,
      name: containerName(appName),
      images: { worker: image },
    }],
  };
}

/** The directory a deployment is made in, and the programs run there. */
class Workshop implements AsyncDisposable {
  readonly app: string;
  readonly #output: string;
  readonly #env: Record<string, string>;
  #disposed = false;

  constructor(
    private readonly ctx: BehaviorContext,
    private readonly outside: Outside,
    readonly root: string,
  ) {
    this.app = `${root}/app`;
    this.#output = `${root}/output.ndjson`;
    this.#env = {
      PATH: outside.host.env("PATH") ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: `${root}/home`,
      TMPDIR: root,
      DOCKER_CONFIG: `${root}/docker`,
      CI: "true",
      NO_COLOR: "1",
    };
  }

  async prepare(): Promise<void> {
    for (const directory of ["home", "docker"]) {
      await Deno.mkdir(`${this.root}/${directory}`);
    }
    for (const file of [...APP_FILES, ...IMAGE_FILES]) {
      const target = `${this.root}/${file}`;
      await Deno.mkdir(target.slice(0, target.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.copyFile(this.ctx.extensionFile(file), target);
    }
    const packed = PackedSchema.parse(
      JSON.parse(
        await Deno.readTextFile(this.ctx.extensionFile("app/packages.json")),
      ),
    );
    for (const path of NPM_FILES) {
      const file = packed[path];
      if (file === undefined) {
        throw new PoolError(`The app's packages.json has no ${path}.`);
      }
      await Deno.writeTextFile(
        `${this.app}/${path}`,
        JSON.stringify(file, null, 2),
      );
    }
    const version = await this.#run({ program: "node", args: ["--version"] });
    const [major = 0, minor = 0] = version.replace(/^v/, "").split(".")
      .map(Number);
    if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
      throw new PoolError(
        `Wrangler needs Node ${
          MIN_NODE.join(".")
        } or newer, and this is ${version.trim()}.`,
      );
    }
    await this.#run({
      program: "npm",
      args: ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
      cwd: this.app,
    });
  }

  /**
   * Find this user's Docker and its build plugin, but not their logins. The
   * one that Wrangler makes stays in the temporary directory.
   */
  async docker(): Promise<void> {
    const { host } = this.outside;
    const home = host.env("DOCKER_CONFIG") ?? `${host.env("HOME")}/.docker`;
    const env = { ...this.#env, HOME: host.env("HOME") ?? "" };
    const endpoint = host.env("DOCKER_HOST") ?? (await this.#run({
      program: "docker",
      args: [
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
      ],
      env: { ...env, DOCKER_CONFIG: home },
    })).trim();
    this.#env.DOCKER_HOST = endpoint;
    await Deno.writeTextFile(
      `${this.root}/docker/config.json`,
      JSON.stringify({
        cliPluginsExtraDirs: [`${home}/cli-plugins`],
        // Without any entry, Docker would look for a keychain to put
        // Wrangler's short-lived registry login in.
        auths: { "unused.invalid": {} },
      }),
    );
    await this.#run({ program: "docker", args: ["buildx", "version"] });
    await this.#run({ program: "docker", args: ["version"] });
  }

  /** The only account Wrangler's login has, or a clear refusal. */
  async loginAccount(): Promise<string> {
    const stdout = await this.#wrangler(["whoami", "--json"], undefined);
    const parsed = WhoamiSchema.safeParse(parseWranglerJson(stdout));
    if (!parsed.success) {
      throw new PoolError(
        "Wrangler did not say which accounts it is logged in to.",
      );
    }
    const { accounts } = parsed.data;
    if (accounts.length === 1) return accounts[0].id;
    throw new PoolError(
      `The Wrangler login has ${accounts.length} Cloudflare accounts. Set accountId to the one to use.`,
    );
  }

  /** The credential Wrangler's login uses, from `wrangler auth token`. */
  async authToken(): Promise<Auth> {
    const stdout = await this.#wrangler(
      ["auth", "token", "--json"],
      undefined,
    );
    const parsed = AuthSchema.safeParse(parseWranglerJson(stdout));
    if (!parsed.success) {
      throw new PoolError(
        "Wrangler did not say how it signs in. Run wrangler login or set apiToken.",
      );
    }
    const auth = parsed.data;
    return auth.type === "api_key"
      ? { type: "key", key: auth.key, email: auth.email }
      : { type: "token", token: auth.token };
  }

  async wrangler(
    args: string[],
    account: Account,
    { log = false }: { log?: boolean } = {},
  ): Promise<string> {
    return await this.#wrangler(args, account, log);
  }

  async #wrangler(
    args: string[],
    account: Account | undefined,
    log = false,
  ): Promise<string> {
    return await this.#run({
      program: "node",
      args: ["node_modules/wrangler/bin/wrangler.js", ...args],
      cwd: this.app,
      log,
      env: this.#wranglerEnv(account),
    }, account ? authSecrets(account.auth) : []);
  }

  #wranglerEnv(account: Account | undefined) {
    const login: Record<string, string> = {};
    for (const name of LOGIN_ENV) {
      const value = this.outside.host.env(name);
      if (value !== undefined) login[name] = value;
    }
    const token: Record<string, string> = account?.given
      ? account.auth.type === "token"
        ? { CLOUDFLARE_API_TOKEN: account.auth.token }
        : {
          CLOUDFLARE_API_KEY: account.auth.key,
          CLOUDFLARE_EMAIL: account.auth.email,
        }
      : {};
    const env = {
      ...this.#env,
      ...login,
    };
    if (account) {
      env.CLOUDFLARE_ACCOUNT_ID = account.accountId;
      Object.assign(env, token);
    }
    env.WRANGLER_LOG_PATH = `${this.root}/logs`;
    env.WRANGLER_OUTPUT_FILE_PATH = this.#output;
    env.WRANGLER_SEND_METRICS = "false";
    env.WRANGLER_SEND_ERROR_REPORTS = "false";
    return { ...env, ...this.outside.env };
  }

  /** What Wrangler says it deployed, for programs. */
  async deployed(): Promise<{ url: string; versionId?: string }> {
    const text = await Deno.readTextFile(this.#output).catch(() => "");
    const deployed = text.split("\n").filter(Boolean)
      .map((line) => OutputSchema.safeParse(JSON.parse(line)).data)
      .find((line) => line !== undefined);
    const url = deployed?.targets?.find((target) => isAddress(target));
    if (!deployed || !url) {
      throw new PoolError(
        "Wrangler did not say where the app is. Does the account have a workers.dev subdomain?",
      );
    }
    return {
      url: url.replace(/\/+$/, ""),
      versionId: deployed.version_id ?? undefined,
    };
  }

  async #run(
    command: Omit<Command, "env"> & { env?: Record<string, string> },
    extraSecrets: (string | undefined)[] = [],
  ): Promise<string> {
    const secrets = [...extraSecrets, this.ctx.globalArgs.token];
    return await this.outside.run(
      { env: this.#env, secrets, ...command },
      this.ctx,
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Deno.remove(this.root, { recursive: true }).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}

const isAddress = (target: string): boolean => /^https?:\/\//.test(target);
