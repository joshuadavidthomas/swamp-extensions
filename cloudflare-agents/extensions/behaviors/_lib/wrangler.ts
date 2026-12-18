// SPDX-License-Identifier: MIT
/**
 * Cloudflare, through the Wrangler that the app's lock file names. Wrangler
 * builds the Worker and signs in with its own login, and its credentials are
 * only in its environment.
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

/** Variables of this process that the programs need to work at all. */
const INHERITED = [
  ...["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"],
  ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["NPM_CONFIG_REGISTRY", "npm_config_registry", "NPM_CONFIG_USERCONFIG"],
  "WRANGLER_DOCKER_BIN",
  // The `@swamp/cloudflare` types read this one too.
  "CLOUDFLARE_API_BASE_URL",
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
}

/** Runs a program; the tests give another. */
export type Run = (command: Command) => Promise<CommandOutput>;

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
    })),
  }),
});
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
  ) {
    this.#secrets = account.apiToken ? [account.apiToken] : [];
  }

  /** Install the app's packages, exactly as its lock file has them. */
  static async install(
    dir: string,
    account: Account,
    signal: AbortSignal,
    run: Run = runCommand,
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
    return new Wrangler(dir, account, signal, run);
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
    return {
      versionId: live.version_id,
      deployedAt: new Date(deployment.created_on).toISOString(),
      vars: Object.fromEntries(vars),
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
