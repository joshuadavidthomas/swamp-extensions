// SPDX-License-Identifier: MIT
/**
 * Cloudflare, through the app's pinned `cf` command. `cf` builds the app with
 * the Cloudflare Vite plugin, pushes its container image, and uploads the
 * Worker; its own login is used unless an API token is given.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { CloudflareAgentsError } from "./errors.ts";
import { type Command, type CommandOutput, runCommand } from "./process.ts";
import { type JsonValue } from "./schemas.ts";

const MAX_MESSAGE_LENGTH = 1_500;
/** What Cloudflare answers for a Worker that does not exist. */
const NO_SUCH_WORKER = /404|not found|does not exist|10007|10090/i;

/** Variables of this process that the programs need to work at all. */
const INHERITED = [
  ...["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"],
  ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"],
  ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
  ...["http_proxy", "https_proxy", "no_proxy"],
  ...["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"],
  ...["NPM_CONFIG_REGISTRY", "npm_config_registry", "NPM_CONFIG_USERCONFIG"],
  ...["DOCKER_HOST", "DOCKER_CONFIG"],
  ...["CLOUDFLARE_API_BASE_URL", "CLOUDFLARE_CONTAINER_REGISTRY"],
] as const;
/** Sign-in variables for when no token is given. */
const SIGN_IN = [
  ...["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL"],
] as const;

/** A Worker as Cloudflare has it now. */
export interface DeployedWorker {
  versionId: string;
  deployedAt?: string;
  /** Its plain variables. Secrets are never among them. */
  vars: Record<string, string>;
}

/** What an upload made. */
export interface Upload {
  versionId: string;
  /** Addresses `cf deploy` says the Worker answers at. */
  urls: string[];
}

/** A container application of the app. */
export interface ContainerApplication {
  id: string;
  name: string;
}

/** An image tag in the account's registry. */
export interface CfImage {
  name: string;
  tags: string[];
}

/** The calls to Cloudflare that a deployment needs. */
export interface Cloudflare {
  /** The live version of a Worker, or nothing if there is no such Worker. */
  find(workerName: string): Promise<DeployedWorker | undefined>;
  /** Build and upload the prepared app, with its secrets. */
  deploy(secrets: Record<string, string>): Promise<Upload>;
  /** Delete the container application with all its containers. */
  applications(name: string): Promise<ContainerApplication[]>;
  deleteApplication(id: string): Promise<void>;
  /** Every image tag in the account's registry. */
  images(): Promise<CfImage[]>;
  /** Delete an image tag. A missing tag throws the command's error. */
  deleteImage(reference: string): Promise<void>;
  remove(workerName: string): Promise<void>;
}

/** Runs a program; the tests give another. */
export type Run = (command: Command) => Promise<CommandOutput>;

/** Who to sign in as. Without a token, `cf` uses its own login. */
export interface Account {
  apiToken?: string;
  accountId?: string;
}

const BindingSchema = z.looseObject({
  type: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  value: z.string().optional(),
});
/** A Worker variable's text, or nothing when the entry is not plain text. */
const EnvValueSchema = z.union([
  z.string(),
  z.looseObject({
    type: z.string().optional(),
    text: z.string().optional(),
    value: z.string().optional(),
  }).transform((entry) =>
    entry.type === "plain_text" || entry.type === "text"
      ? entry.text ?? entry.value
      : undefined
  ),
]);
/** The envelope the Cloudflare API puts around some answers. */
const EnvelopeSchema = z.looseObject({
  success: z.boolean(),
  result: z.custom<JsonValue>(),
});
const VersionSchema = z.object({
  id: z.string(),
  metadata: z.looseObject({
    created_on: z.string().optional(),
    createdOn: z.string().optional(),
  }).optional(),
  created_on: z.string().optional(),
  createdOn: z.string().optional(),
  bindings: z.array(BindingSchema).nullish(),
  env: z.record(z.string(), EnvValueSchema).optional(),
  resources: z.object({
    bindings: z.array(BindingSchema).nullish(),
  }).optional(),
});
type Version = z.output<typeof VersionSchema>;
const ApplicationsSchema = z.array(z.object({
  id: z.string(),
  name: z.string(),
}));
const ImagesSchema = z.array(z.object({
  name: z.string(),
  tags: z.array(z.string()),
}));
/** The JSON error line `cf` prints when Cloudflare's API refuses a request. */
const CfErrorSchema = z.looseObject({
  error: z.looseObject({
    message: z.string().trim().min(1),
  }),
});
/** Docker push progress, which otherwise fills the end of `cf`'s output. */
const DOCKER_PROGRESS = [
  /\b(?:Waiting|Pushed|Preparing)\b/,
  /^\s*[0-9a-f]{12,64}(?:\s|:|$)/i,
  /\bdigest:/i,
] as const;

const pick = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = Deno.env.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );

/** A `cf` command that failed. */
export class CfCommandError extends CloudflareAgentsError {
  override name = "CfCommandError";
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

/** Remove terminal colors from a program's output. */
function plainText(text: string): string {
  return text.replaceAll(
    new RegExp(String.fromCharCode(27) + String.raw`\[[0-9;]*m`, "g"),
    "",
  );
}

/** Read the JSON that a `cf` command prints. */
export function parseCfJson(stdout: string): JsonValue | undefined {
  const clean = plainText(stdout);
  const start = clean.search(/^[[{]/m);
  if (start < 0) return undefined;
  try {
    return JSON.parse(clean.slice(start)) as JsonValue;
  } catch {
    return undefined;
  }
}

/** What `cf deploy` said it deployed. */
export interface DeployedOutput {
  urls: string[];
  versionId: string | undefined;
}

/** Read what `cf deploy` said it deployed. */
export function parseDeployOutput(stdout: string): DeployedOutput {
  const text = plainText(stdout);
  const versionId = /(?:Current|Worker) Version ID:\s*(\S+)/i.exec(text)?.[1];
  const urls = [
    ...text.matchAll(
      /^\s*(?:[│|├└─]\s*)*(https?:\/\/\S+)\s*$/gm,
    ),
  ]
    .map((match) => match[1]?.replace(/\/+$/, ""))
    .filter((url): url is string => url !== undefined);
  return { urls, versionId };
}

function varsOf(version: Version): Record<string, string> {
  const vars: Record<string, string> = {};
  const bindings = version.bindings ?? version.resources?.bindings ?? [];
  for (const { type, name, text, value } of bindings) {
    if ((type === "plain_text" || type === "text") && name) {
      const plain = text ?? value;
      if (plain !== undefined) vars[name] = plain;
    }
  }
  for (const [name, plain] of Object.entries(version.env ?? {})) {
    if (plain !== undefined) vars[name] = plain;
  }
  return vars;
}

function resultOf(value: JsonValue | undefined): JsonValue | undefined {
  const envelope = EnvelopeSchema.safeParse(value);
  return envelope.success ? envelope.data.result : value;
}

/** Runs Cloudflare commands in a folder that has the app. */
export class Cf implements Cloudflare {
  readonly #secrets: string[];

  private constructor(
    private readonly dir: string,
    private readonly account: Account,
    private readonly appEnv: Record<string, string>,
    private readonly signal: AbortSignal,
    private readonly run: Run,
  ) {
    this.#secrets = account.apiToken ? [account.apiToken] : [];
  }

  /** Install the app's packages, exactly as its lock file has them. */
  static async install(
    dir: string,
    account: Account,
    appEnv: Record<string, string>,
    signal: AbortSignal,
    run: Run = runCommand,
  ): Promise<Cf> {
    const { code, stderr } = await run({
      file: "npm",
      args: [
        ...["ci", "--no-audit", "--no-fund"],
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
    return new Cf(dir, account, appEnv, signal, run);
  }

  async find(workerName: string): Promise<DeployedWorker | undefined> {
    let stdout: string;
    try {
      stdout = await this.#run([
        "workers",
        "versions",
        "get",
        "latest",
        "--worker",
        workerName,
      ]);
    } catch (error) {
      if (
        error instanceof CfCommandError && NO_SUCH_WORKER.test(error.message)
      ) {
        return undefined;
      }
      throw error;
    }
    const parsed = VersionSchema.safeParse(resultOf(parseCfJson(stdout)));
    if (!parsed.success) {
      throw new CloudflareAgentsError(
        "Cloudflare's answer to cf workers versions get is not valid.",
      );
    }
    const version = parsed.data;
    const deployedAt = version.metadata?.created_on ??
      version.metadata?.createdOn ?? version.created_on ?? version.createdOn;
    return {
      versionId: version.id,
      deployedAt: deployedAt === undefined
        ? undefined
        : new Date(deployedAt).toISOString(),
      vars: varsOf(version),
    };
  }

  async deploy(secrets: Record<string, string>): Promise<Upload> {
    this.#secrets.push(...Object.values(secrets));
    const file = `${this.dir}/secrets-${crypto.randomUUID()}.json`;
    try {
      // JSON, so no value is expanded.
      await Deno.writeTextFile(file, JSON.stringify(secrets), {
        mode: 0o600,
        createNew: true,
      });
      const output = await this.#exec([
        "deploy",
        "--secrets-file",
        file,
        "--containers-rollout",
        "immediate",
      ]);
      if (output.code !== 0) {
        throw this.#failed(
          ["deploy", "--secrets-file", file, "--containers-rollout"],
          output,
        );
      }
      const { versionId, urls } = parseDeployOutput(
        `${output.stdout}\n${output.stderr}`,
      );
      if (!versionId) {
        throw new CfCommandError("cf did not say what it deployed.");
      }
      return { versionId, urls };
    } finally {
      await Deno.remove(file).catch(() => {});
    }
  }

  async applications(name: string): Promise<ContainerApplication[]> {
    const stdout = await this.#run([
      "containers",
      "applications",
      "list",
      "--name",
      name,
    ]);
    const parsed = ApplicationsSchema.safeParse(resultOf(parseCfJson(stdout)));
    if (!parsed.success) {
      throw new CloudflareAgentsError(
        "Cloudflare's answer to cf containers applications list is not valid.",
      );
    }
    return parsed.data.filter((application) => application.name === name)
      .map(({ id, name }) => ({ id, name }));
  }

  async deleteApplication(id: string): Promise<void> {
    await this.#run(["containers", "applications", "delete", id, "--force"]);
  }

  async images(): Promise<CfImage[]> {
    const stdout = await this.#run(["containers", "images", "list"]);
    const parsed = ImagesSchema.safeParse(resultOf(parseCfJson(stdout)));
    if (!parsed.success) {
      throw new CloudflareAgentsError(
        "Cloudflare's answer to cf containers images list is not valid.",
      );
    }
    return parsed.data;
  }

  async deleteImage(reference: string): Promise<void> {
    await this.#run(["containers", "images", "delete", reference, "--force"]);
  }

  async remove(workerName: string): Promise<void> {
    await this.#run(["workers", "delete", workerName, "--force"]);
  }

  #env() {
    const { apiToken, accountId } = this.account;
    const inherited = pick(INHERITED);
    const signIn = apiToken
      ? { CLOUDFLARE_API_TOKEN: apiToken }
      : Object.fromEntries(
        Object.entries(pick(SIGN_IN)).filter(([name]) =>
          name !== "CLOUDFLARE_API_TOKEN"
        ),
      );
    const env = {
      ...inherited,
      ...this.appEnv,
      ...signIn,
      CI: "true",
      NO_COLOR: "1",
      CF_SEND_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
    };
    return accountId ? { ...env, CLOUDFLARE_ACCOUNT_ID: accountId } : env;
  }

  async #run(args: string[]): Promise<string> {
    const output = await this.#exec(args);
    if (output.code !== 0) throw this.#failed(args, output);
    return output.stdout;
  }

  async #exec(args: string[]): Promise<CommandOutput> {
    return await this.run({
      file: "npx",
      args: ["cf", ...args],
      cwd: this.dir,
      env: this.#env(),
      signal: this.signal,
    });
  }

  #failed(args: string[], output: CommandOutput): CfCommandError {
    const clean = this.#clean(`${output.stderr}\n${output.stdout}`.trim());
    const detail = (clean ? apiError(clean) : undefined) ??
      lastMeaningful(clean);
    return new CfCommandError(
      `cf ${args.slice(0, 3).join(" ")} failed: ${detail}`,
      output.code ?? undefined,
    );
  }

  #clean(text: string): string {
    return this.#secrets.reduce(
      (clean, secret) => clean.replaceAll(secret, "[redacted]"),
      text,
    );
  }
}

/** Cloudflare's API error message from the JSON line cf prints, if any. */
function apiError(text: string): string | undefined {
  for (const raw of text.split("\n").toReversed()) {
    const line = plainText(raw).trim();
    const start = line.indexOf("{");
    if (start < 0) continue;
    let value: JsonValue;
    try {
      value = JSON.parse(line.slice(start)) as JsonValue;
    } catch {
      continue;
    }
    const parsed = CfErrorSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data.error.message.slice(0, MAX_MESSAGE_LENGTH);
    }
  }
  return undefined;
}

/** The last meaningful lines of output, without Docker push progress. */
function lastMeaningful(text: string): string {
  const lines = plainText(text).split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      line !== "" && !DOCKER_PROGRESS.some((pattern) => pattern.test(line))
    );
  return lines.join("\n").slice(-MAX_MESSAGE_LENGTH).trim() ||
    "it gave no reason";
}

/** The end of a program's output, fit for an error message. */
function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(-MAX_MESSAGE_LENGTH) ||
    "it gave no reason";
}
