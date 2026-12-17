// SPDX-License-Identifier: MIT
/**
 * Cloudflare, through the Wrangler that the app's lock file names. Wrangler
 * builds the Worker and signs in with its own login, and its credentials are
 * only in its environment. The one exception is the list of container
 * applications, which Wrangler gives only a page of: it is read from
 * Cloudflare's API, with the credentials Wrangler says it uses.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { CloudflareAgentsError } from "./errors.ts";
import { type Command, type CommandOutput, runCommand } from "./process.ts";
import { type JsonValue } from "./schemas.ts";

const MAX_MESSAGE_LENGTH = 1_500;
/** What Cloudflare answers for a Worker that does not exist. */
const NO_SUCH_WORKER = [10007, 10090];
/** What Wrangler says for a container application that does not exist. */
const NO_SUCH_APPLICATION = /Application is not found/i;
/** Cloudflare's API, unless Wrangler is told of another. */
const API_BASE_URL = "https://api.cloudflare.com/client/v4";
/** Container applications asked for at once; Cloudflare takes up to 500. */
const PAGE_SIZE = 100;
/** Pages read at most, which no account comes near. */
const MAX_PAGES = 1_000;

/** Variables of this process that the programs need to work at all. */
const INHERITED = [
  ...["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"],
  ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["NPM_CONFIG_REGISTRY", "npm_config_registry", "NPM_CONFIG_USERCONFIG"],
  ...["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "WRANGLER_DOCKER_BIN"],
  // The `@swamp/cloudflare` types read this one too.
  "CLOUDFLARE_API_BASE_URL",
  "CLOUDFLARE_CONTAINER_REGISTRY",
] as const;
/** Wrangler's own variables for signing in, for when no token is given. */
const SIGN_IN = [
  ...["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"],
  "WRANGLER_HOME",
] as const;

/** A Worker as Cloudflare has it now. */
export interface DeployedWorker {
  versionId: string;
  deployedAt: string;
  /** Its plain variables. Secrets are never among them. */
  vars: Record<string, string>;
  /** Ids of its Durable Object namespaces, by class. */
  namespaces: Record<string, string>;
}

/** A container application, as Cloudflare has it now. */
export interface ContainerApplication {
  /** For a Durable Object's containers, the id of its namespace. */
  id: string;
  name: string;
  /** Instances that run now and are billed. */
  activeInstances?: number;
  createdAt?: string;
  /** The Durable Object namespace whose containers it runs, if any. */
  namespaceId?: string;
}

/** What an upload made. */
export interface Upload {
  versionId: string;
  /** Addresses Wrangler says the Worker answers at. */
  urls: string[];
}

/** The calls to Cloudflare that a deployment needs. */
export interface Cloudflare {
  /** The live version of a Worker, or nothing if there is no such Worker. */
  find(workerName: string): Promise<DeployedWorker | undefined>;
  /** Build and upload the prepared app, with its secrets. */
  deploy(secrets: Record<string, string>): Promise<Upload>;
  remove(workerName: string): Promise<void>;
  /** Names of a Worker's secrets. Their values are never read. */
  secretNames(workerName: string): Promise<string[]>;
  /**
   * Delete one secret of a Worker. Cloudflare does it with a new version that
   * lacks it, made from the live one and deployed at once.
   */
  removeSecret(workerName: string, name: string): Promise<void>;
  /** Fail with a clear message if Docker, which builds the image, is not there. */
  checkDocker(): Promise<void>;
  /** A container application by id, or nothing if there is none. */
  application(id: string): Promise<ContainerApplication | undefined>;
  removeApplication(id: string): Promise<void>;
  /** Every container application of the account, from all pages. */
  listApplications(): Promise<ContainerApplication[]>;
  /** Tags of a repository in Cloudflare's registry. */
  imageTags(repository: string): Promise<string[]>;
  /** Delete one tag, and with it the image if no other tag has it. */
  removeImage(repository: string, tag: string): Promise<void>;
}

/** Runs a program; the tests give another. */
export type Run = (command: Command) => Promise<CommandOutput>;
/** Makes a request; the tests give another. */
export type Fetch = typeof fetch;

/** Who to sign in as. Without a token, Wrangler uses its own login. */
export interface Account {
  apiToken?: string;
  accountId?: string;
}

const DeploymentSchema = z.object({
  created_on: z.string(),
  versions: z.array(z.object({
    version_id: z.string(),
    percentage: z.number(),
  })).min(1),
});
const VersionSchema = z.object({
  resources: z.object({
    bindings: z.array(z.looseObject({
      type: z.string(),
      name: z.string().optional(),
      text: z.string().optional(),
      class_name: z.string().optional(),
      namespace_id: z.string().optional(),
    })),
  }),
});
const ApplicationSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  created_at: z.string().optional(),
  health: z.looseObject({
    instances: z.looseObject({ active: z.number().optional() }),
  }).optional(),
  durable_objects: z.looseObject({ namespace_id: z.string() }).optional(),
});
/** One page of `GET /accounts/{id}/containers/applications`. */
const ApplicationPageSchema = z.looseObject({
  success: z.boolean(),
  errors: z.array(z.looseObject({ message: z.string() })).optional(),
  result: z.array(ApplicationSchema).nullish(),
  result_info: z.looseObject({ next_page_token: z.string().nullish() })
    .nullish(),
});
const SecretsSchema = z.array(z.looseObject({ name: z.string() }));
/** What `wrangler auth token --json` says it signs in with. */
const AuthSchema = z.union([
  z.object({ type: z.enum(["api_token", "oauth"]), token: z.string() }),
  z.object({ type: z.literal("api_key"), key: z.string(), email: z.string() }),
]);
const WhoamiSchema = z.looseObject({
  accounts: z.array(z.looseObject({ id: z.string() })),
});
const ImagesSchema = z.array(z.object({
  name: z.string(),
  tags: z.array(z.string()),
}));
/** Lines of the file in which Wrangler reports what it did. */
const ReportSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("deploy"),
    version_id: z.string().nullable(),
    targets: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("command-failed"),
    code: z.union([z.number(), z.string()]).optional(),
    message: z.string(),
  }),
]);
type Report = z.output<typeof ReportSchema>;

const pick = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = Deno.env.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );

/** A Wrangler command that failed, with the code Cloudflare gave. */
class WranglerError extends CloudflareAgentsError {
  override name = "WranglerError";
  constructor(message: string, readonly code?: number | string) {
    super(message);
  }
}

/** Runs Wrangler in a folder that has the app. */
export class Wrangler implements Cloudflare {
  #calls = 0;
  readonly #secrets: string[];

  private constructor(
    private readonly dir: string,
    private readonly account: Account,
    private readonly signal: AbortSignal,
    private readonly run: Run,
    private readonly fetch: Fetch,
  ) {
    this.#secrets = account.apiToken ? [account.apiToken] : [];
  }

  /** Install the app's packages, exactly as its lock file has them. */
  static async install(
    dir: string,
    account: Account,
    signal: AbortSignal,
    run: Run = runCommand,
    fetcher: Fetch = (input, init) => fetch(input, init),
  ): Promise<Wrangler> {
    const { code, stderr } = await run({
      file: "npm",
      args: [
        ...["ci", "--omit=dev", "--no-audit", "--no-fund"],
        // None of the packages needs one to work.
        "--ignore-scripts",
      ],
      cwd: dir,
      // No credentials: this runs code from the network.
      env: pick(INHERITED),
      signal,
    });
    if (code !== 0) {
      throw new CloudflareAgentsError(
        `npm could not install the app's packages: ${tidy(stderr)}`,
      );
    }
    return new Wrangler(dir, account, signal, run, fetcher);
  }

  async find(workerName: string): Promise<DeployedWorker | undefined> {
    const name = `--name=${workerName}`;
    let deployment;
    try {
      deployment = DeploymentSchema.parse(
        await this.#json(["deployments", "status", name]),
      );
    } catch (error) {
      if (
        error instanceof WranglerError &&
        NO_SUCH_WORKER.includes(Number(error.code))
      ) return undefined;
      throw error;
    }
    const [live] = deployment.versions
      .toSorted((a, b) => b.percentage - a.percentage);
    const { resources } = VersionSchema.parse(
      await this.#json(["versions", "view", live.version_id, name]),
    );
    const vars = resources.bindings.flatMap(({ type, name, text }) =>
      type === "plain_text" && name && text !== undefined ? [[name, text]] : []
    );
    const namespaces = resources.bindings.flatMap((binding) =>
      binding.type === "durable_object_namespace" && binding.class_name &&
        binding.namespace_id
        ? [[binding.class_name, binding.namespace_id]]
        : []
    );
    return {
      versionId: live.version_id,
      deployedAt: new Date(deployment.created_on).toISOString(),
      vars: Object.fromEntries(vars),
      namespaces: Object.fromEntries(namespaces),
    };
  }

  async deploy(secrets: Record<string, string>): Promise<Upload> {
    this.#secrets.push(...Object.values(secrets));
    const file = `${this.dir}/secrets-${crypto.randomUUID()}.json`;
    try {
      // JSON, because Wrangler expands `$NAME` in the other format.
      await Deno.writeTextFile(file, JSON.stringify(secrets), {
        mode: 0o600,
        createNew: true,
      });
      const { reports } = await this.#run([
        ...["deploy", `--secrets-file=${file}`],
        `--message=Deployed by Swamp`,
      ]);
      const report = reports.find((each) => each.type === "deploy");
      if (!report?.version_id) {
        throw new WranglerError("Wrangler did not say what it deployed.");
      }
      return { versionId: report.version_id, urls: report.targets ?? [] };
    } finally {
      await Deno.remove(file).catch(() => {});
    }
  }

  async remove(workerName: string): Promise<void> {
    await this.#run(["delete", workerName]);
  }

  async secretNames(workerName: string): Promise<string[]> {
    const args = ["secret", "list", `--name=${workerName}`, "--format=json"];
    const { stdout } = await this.#run(args);
    return SecretsSchema.parse(this.#parse(stdout, args))
      .map(({ name }) => name);
  }

  async removeSecret(workerName: string, name: string): Promise<void> {
    // Without a terminal, Wrangler takes its own question as answered yes.
    await this.#run(["secret", "delete", name, `--name=${workerName}`]);
  }

  async checkDocker(): Promise<void> {
    const docker = Deno.env.get("WRANGLER_DOCKER_BIN") || "docker";
    const output = await this.run({
      file: docker,
      args: ["info", "--format", "{{.ServerVersion}}"],
      cwd: this.dir,
      env: pick(INHERITED),
      signal: this.signal,
    }).catch((error: Error) => ({
      code: -1,
      stdout: "",
      stderr: error.message,
    }));
    if (output.code === 0) return;
    throw new CloudflareAgentsError(
      `The containers need Docker, which Wrangler builds their image with, but \`${docker} info\` failed: ${
        tidy(output.stderr || output.stdout)
      } Start Docker, or set WRANGLER_DOCKER_BIN and DOCKER_HOST for another engine, or deploy with containers set to none. Nothing was changed.`,
    );
  }

  async application(id: string): Promise<ContainerApplication | undefined> {
    let found;
    try {
      found = ApplicationSchema.parse(
        await this.#json(["containers", "info", id]),
      );
    } catch (error) {
      if (
        error instanceof WranglerError &&
        NO_SUCH_APPLICATION.test(error.message)
      ) return undefined;
      throw error;
    }
    return applicationOf(found);
  }

  async removeApplication(id: string): Promise<void> {
    await this.#run(["containers", "delete", id]);
  }

  /**
   * `wrangler containers list --json` gives the first page only, and no flag
   * of it gives the others, so this pages through the API that it reads.
   */
  async listApplications(): Promise<ContainerApplication[]> {
    const headers = await this.#credentials();
    const base = (Deno.env.get("CLOUDFLARE_API_BASE_URL") || API_BASE_URL)
      .replace(/\/+$/, "");
    const url = new URL(
      `${base}/accounts/${await this.#accountId()}/containers/applications`,
    );
    url.searchParams.set("per_page", String(PAGE_SIZE));
    const found: ContainerApplication[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await this.fetch(url, { headers, signal: this.signal });
      const body = ApplicationPageSchema.safeParse(
        await response.json().catch(() => null),
      ).data;
      if (!response.ok || !body?.success) {
        const reason = body?.errors?.map(({ message }) => message).join(" ");
        throw new WranglerError(
          `Cloudflare did not list the container applications: ${response.status} ${
            this.#clean(reason || response.statusText)
          }`,
        );
      }
      found.push(...(body.result ?? []).map(applicationOf));
      const next = body.result_info?.next_page_token;
      if (!next) return found;
      url.searchParams.set("page_token", next);
    }
    throw new WranglerError(
      `Cloudflare listed more than ${MAX_PAGES} pages of container applications.`,
    );
  }

  async imageTags(repository: string): Promise<string[]> {
    const pattern = `(^|/)${repository.replaceAll(".", "\\.")}$`;
    const found = ImagesSchema.parse(
      await this.#json(["containers", "images", "list", `--filter=${pattern}`]),
    );
    return found.filter(({ name }) => name === repository)
      .flatMap(({ tags }) => tags);
  }

  async removeImage(repository: string, tag: string): Promise<void> {
    await this.#run([
      ...["containers", "images", "delete", `${repository}:${tag}`],
      "--skip-confirmation",
    ]);
  }

  async #json(args: string[]): Promise<JsonValue> {
    const { stdout } = await this.#run([...args, "--json"]);
    return this.#parse(stdout, args);
  }

  #parse(stdout: string, args: string[]): JsonValue {
    try {
      return JSON.parse(stdout.slice(stdout.search(/^[[{]/m)));
    } catch {
      throw new WranglerError(
        `wrangler ${args.slice(0, 3).join(" ")} did not answer in JSON.`,
      );
    }
  }

  /** Headers that sign in to the API as Wrangler does. */
  async #credentials(): Promise<Record<string, string>> {
    const { apiToken } = this.account;
    if (apiToken) return { Authorization: `Bearer ${apiToken}` };
    const auth = AuthSchema.parse(
      await this.#json(["auth", "token"]),
    );
    if (auth.type === "api_key") {
      this.#secrets.push(auth.key);
      return { "X-Auth-Email": auth.email, "X-Auth-Key": auth.key };
    }
    this.#secrets.push(auth.token);
    return { Authorization: `Bearer ${auth.token}` };
  }

  /** The account, as given, or the only one that the login has. */
  async #accountId(): Promise<string> {
    const given = this.account.accountId ||
      pick(["CLOUDFLARE_ACCOUNT_ID"]).CLOUDFLARE_ACCOUNT_ID;
    if (given) return given;
    const { accounts } = WhoamiSchema.parse(await this.#json(["whoami"]));
    if (accounts.length === 1) return accounts[0].id;
    throw new CloudflareAgentsError(
      `The login has ${accounts.length} Cloudflare accounts. Set accountId to the one to use.`,
    );
  }

  async #run(
    args: string[],
  ): Promise<CommandOutput & { reports: Report[] }> {
    const { apiToken, accountId } = this.account;
    const report = `${this.dir}/wrangler-${++this.#calls}.ndjson`;
    const output = await this.run({
      file: "node",
      args: [
        "node_modules/wrangler/bin/wrangler.js",
        ...args,
        "--config=wrangler.json",
      ],
      cwd: this.dir,
      env: {
        ...pick(INHERITED),
        // Never both: Wrangler would choose.
        ...(apiToken ? { CLOUDFLARE_API_TOKEN: apiToken } : pick(SIGN_IN)),
        ...(accountId
          ? { CLOUDFLARE_ACCOUNT_ID: accountId }
          : pick(["CLOUDFLARE_ACCOUNT_ID"])),
        NO_COLOR: "1",
        WRANGLER_HIDE_BANNER: "true",
        WRANGLER_LOG_PATH: `${this.dir}/wrangler-logs`,
        WRANGLER_OUTPUT_FILE_PATH: report,
        WRANGLER_SEND_METRICS: "false",
      },
      signal: this.signal,
    });
    const lines = await Deno.readTextFile(report).catch(() => "");
    const reports = lines.split("\n").flatMap((line) =>
      ReportSchema.safeParse(parseJson(line)).data ?? []
    );
    if (output.code === 0) return { ...output, reports };
    const failed = reports.find((each) => each.type === "command-failed");
    throw new WranglerError(
      `wrangler ${
        args.filter((arg) => !arg.startsWith("-")).slice(0, 3).join(" ")
      } failed: ${
        this.#clean(failed?.message ?? (output.stderr || output.stdout))
      }`,
      failed?.code,
    );
  }

  #clean(text: string): string {
    return tidy(this.#secrets.reduce(
      (clean, secret) => clean.replaceAll(secret, "[redacted]"),
      text,
    ));
  }
}

function applicationOf(
  found: z.output<typeof ApplicationSchema>,
): ContainerApplication {
  return {
    id: found.id,
    name: found.name,
    activeInstances: found.health?.instances.active,
    createdAt: found.created_at,
    ...(found.durable_objects &&
      { namespaceId: found.durable_objects.namespace_id }),
  };
}

function parseJson(text: string): JsonValue {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The end of a program's output, fit for an error message. */
function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(-MAX_MESSAGE_LENGTH) ||
    "it gave no reason";
}
