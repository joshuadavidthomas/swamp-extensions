// SPDX-License-Identifier: MIT
/**
 * Deploys the app and its image with the project's pinned `cf` command, and
 * removes them.
 *
 * `cf` runs in a temporary copy of the app. It uses its own login unless
 * apiToken is given; Docker credentials are kept in the temporary directory.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { AppClient } from "./client.ts";
import { CfClient, parseCfJson, parseDeployOutput } from "./cloudflare.ts";
import { type Command, type Run, run } from "./commands.ts";
import { type BehaviorContext, type Host, thisProcess } from "./context.ts";
import { CommandError, PoolError, UnavailableError } from "./errors.ts";
import { pause } from "./pause.ts";
import { type Deployment, type Info } from "./schemas.ts";

/** npm's files, which ship together in `app/packages.json`. */
export const NPM_FILES = [
  "package.json",
  "package-lock.json",
] as const;

/** Every other file that `deploy` needs, as the manifest ships it. */
export const APP_FILES = [
  "app/cloudflare.config.ts",
  "app/config-values.json",
  "app/src/auth.ts",
  "app/src/env.d.ts",
  "app/src/exits.ts",
  "app/src/index.ts",
  "app/src/pool.ts",
  "app/src/protocol.ts",
  "app/src/worker.ts",
  "app/tsconfig.json",
  "app/vite.config.ts",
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
  /** More environment for `cf` and the programs it runs. */
  env: Record<string, string>;
}

/** What deploy and delete use unless a caller provides its own. */
export const defaultOutside: Outside = {
  run,
  host: thisProcess,
  env: {},
};

const ConfigValuesSchema = z.object({
  SWAMP_VERSION: z.string(),
  CODEX_VERSION: z.string(),
  CLAUDE_VERSION: z.string(),
});

const PackedSchema = z.record(z.string(), z.json());

const ImagesSchema = z.array(
  z.object({ name: z.string(), tags: z.array(z.string()) }),
);

/** What `cf auth whoami --json` says about the login. */
const WhoamiSchema = z.looseObject({
  authenticated: z.boolean().optional(),
  accounts: z.array(z.looseObject({ id: z.string() })).optional(),
});

/** The operator's login configuration and network settings for `cf`. */
const LOGIN_ENV = [
  ...["HOME", "USER", "LOGNAME", "LANG", "LC_ALL"],
  ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["CLOUDFLARE_API_BASE_URL", "CLOUDFLARE_CONTAINER_REGISTRY"],
  ...["CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"],
] as const;

/** Where `cf deploy` put the app. */
interface DeployedLocation {
  url: string;
  versionId?: string;
}

/** One account and the credentials for it. */
interface Account {
  accountId: string;
  /** Set when the behavior was given the token, rather than using `cf`'s login. */
  apiToken?: string;
}

interface Connection {
  account: Account;
  /** The temporary workshop made to read the login, when one was needed. */
  workshop?: Workshop;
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

  /** Dispose any temporary workshop created to read the login. */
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
      return { account: { accountId: knownId, apiToken: givenToken } };
    }
    const workshop = new Workshop(
      this.ctx,
      this.#outside,
      await Deno.makeTempDir({ prefix: "swamp-worker-pool-" }),
    );
    try {
      await workshop.prepare();
      if (knownId) {
        return {
          account: { accountId: knownId, apiToken: givenToken },
          workshop,
        };
      }
      const whoami = await workshop.whoami(givenToken);
      if (!whoami.authenticated) {
        throw new PoolError(
          givenToken
            ? "cf did not accept the apiToken."
            : "cf is not logged in. Run cf auth login or set apiToken.",
        );
      }
      const accountId = knownId ?? workshop.onlyAccount(whoami);
      const account: Account = { accountId, apiToken: givenToken };
      return { account, workshop };
    } catch (error) {
      await workshop[Symbol.asyncDispose]();
      throw error;
    }
  }

  #client(workshop: Workshop, account: Account): CfClient {
    return new CfClient((args) => workshop.cf(args, account));
  }

  /** Refuse to touch a Worker that is not a pool app. */
  async #owned(workshop: Workshop, account: Account): Promise<boolean> {
    const { appName } = this.ctx.globalArgs;
    const ownership = await this.#client(workshop, account).ownership(appName);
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
      const workshop = connection.workshop ?? (own = await this.#workshop());
      const { account } = connection;
      await this.#owned(workshop, account);
      await workshop.docker();
      const values = ConfigValuesSchema.parse(
        JSON.parse(
          await Deno.readTextFile(`${workshop.app}/config-values.json`),
        ),
      );
      const secrets = `${workshop.root}/secrets.json`;
      await Deno.writeTextFile(secrets, JSON.stringify({ POOL_TOKEN: token }), {
        mode: 0o600,
      });
      const stdout = await workshop.cf(
        [
          "deploy",
          "--secrets-file",
          secrets,
          "--containers-rollout",
          "immediate",
        ],
        account,
        {
          log: true,
          captureStderr: true,
          env: {
            SWAMP_WORKER_APP_NAME: appName,
            SWAMP_WORKER_SWAMP_VERSION: swampVersion,
            SWAMP_WORKER_MAX_WORKERS: String(maxWorkers),
          },
        },
      );
      const { url, versionId } = workshop.deployed(stdout);
      const wanted = {
        swampVersion,
        codexVersion: values.CODEX_VERSION,
        claudeVersion: values.CLAUDE_VERSION,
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
      const workshop = connection.workshop ?? (own = await this.#workshop());
      const { account } = connection;
      const client = this.#client(workshop, account);
      if (!await this.#owned(workshop, account)) return false;
      const container = containerName(appName);
      for (const { id, name } of await client.applications(container)) {
        await client.deleteApplication(id);
        logger.info("Deleted the container application {name}", { name });
      }
      const imageName = `${container}-worker`;
      const listImages = async () =>
        ImagesSchema.parse(await client.images()).filter(({ name }) =>
          name === imageName || name.endsWith(`/${imageName}`)
        );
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
          await client.deleteImage(reference);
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
      await client.deleteWorker(appName);
      logger.info("Deleted the Worker {name}", { name: appName });
      return true;
    } finally {
      if (own) await own[Symbol.asyncDispose]();
      await this.close();
    }
  }

  /** A temporary copy of the app, with its npm packages installed. */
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

/** The directory a deployment is made in, and the programs run there. */
class Workshop implements AsyncDisposable {
  readonly app: string;
  readonly #env: Record<string, string>;
  #disposed = false;

  constructor(
    private readonly ctx: BehaviorContext,
    private readonly outside: Outside,
    readonly root: string,
  ) {
    this.app = `${root}/app`;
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
        `cf needs Node ${
          MIN_NODE.join(".")
        } or newer, and this is ${version.trim()}.`,
      );
    }
    await this.#run({
      program: "npm",
      args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      cwd: this.app,
    });
  }

  /**
   * Find this user's Docker and its build plugin, but not their logins. The
   * one that `cf` makes stays in the temporary directory.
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
        // cf's short-lived registry login in.
        auths: { "unused.invalid": {} },
      }),
    );
    await this.#run({ program: "docker", args: ["buildx", "version"] });
    await this.#run({ program: "docker", args: ["version"] });
  }

  /** What `cf auth whoami --json` says about the login. */
  async whoami(apiToken: string | undefined): Promise<
    { authenticated: boolean; accounts: string[] }
  > {
    const stdout = await this.cf(
      ["auth", "whoami", "--json"],
      undefined,
      { apiToken },
    );
    const parsed = WhoamiSchema.safeParse(parseCfJson(stdout));
    if (!parsed.success) {
      throw new PoolError("cf did not say which accounts it is logged in to.");
    }
    const accounts = (parsed.data.accounts ?? []).map(({ id }) => id);
    return {
      authenticated: parsed.data.authenticated ?? accounts.length > 0,
      accounts,
    };
  }

  /** The only account of the login or API token, or a clear refusal. */
  onlyAccount(whoami: { accounts: string[] }): string {
    if (whoami.accounts.length === 1) return whoami.accounts[0];
    if (whoami.accounts.length === 0) {
      throw new PoolError("The Cloudflare credentials access no accounts.");
    }
    throw new PoolError(
      `The cf login has ${whoami.accounts.length} Cloudflare accounts. Set accountId to the one to use.`,
    );
  }

  async cf(
    args: string[],
    account: Account | undefined,
    { log = false, apiToken, env = {}, captureStderr = false }: {
      log?: boolean;
      apiToken?: string;
      env?: Record<string, string>;
      captureStderr?: boolean;
    } = {},
  ): Promise<string> {
    return await this.#run({
      program: "npx",
      args: ["cf", ...args],
      cwd: this.app,
      log,
      captureStderr,
      env: { ...this.#cfEnv(account, apiToken), ...env },
    }, [account?.apiToken, apiToken]);
  }

  #cfEnv(account: Account | undefined, explicitToken?: string) {
    const login: Record<string, string> = {};
    for (const name of LOGIN_ENV) {
      const value = this.outside.host.env(name);
      if (value !== undefined) login[name] = value;
    }
    const token = account?.apiToken ?? explicitToken;
    const env = {
      ...this.#env,
      ...login,
      CF_SEND_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
      ...this.outside.env,
    };
    const withAccount = account
      ? { ...env, CLOUDFLARE_ACCOUNT_ID: account.accountId }
      : env;
    return token !== undefined
      ? { ...withAccount, CLOUDFLARE_API_TOKEN: token }
      : withAccount;
  }

  /** What `cf deploy` said it deployed. */
  deployed(stdout: string): DeployedLocation {
    const { url, versionId } = parseDeployOutput(stdout);
    if (!url) {
      throw new PoolError(
        "cf did not say where the app is. Does the account have a workers.dev subdomain?",
      );
    }
    return { url, versionId };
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
