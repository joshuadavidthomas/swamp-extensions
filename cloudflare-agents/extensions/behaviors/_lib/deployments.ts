// SPDX-License-Identifier: MIT
/**
 * The life of one deployed app. Each method looks at what Cloudflare has before
 * it changes anything, so it can be repeated after it was stopped at any point.
 *
 * @module
 */
import { kill } from "node:process";
import { z } from "npm:zod@4";
import {
  type AppSettings,
  configureApp,
  CONTAINER_AGENTS,
  CONTAINER_CLASSES,
  type ContainerAgent,
  containerNames,
  imageRepositories,
  MARKER,
  markerOf,
  writeApp,
} from "./app_files.ts";
import { AppClient } from "./client.ts";
import { CloudflareAgentsError } from "./errors.ts";
import type { BaseContext, DataHandle, MethodResult } from "./context.ts";
import { pause } from "./pause.ts";
import { DeploymentRecordSchema, isSafeUrl } from "./schemas.ts";
import {
  type Cloudflare,
  type ContainerApplication,
  type DeployedWorker,
  Wrangler,
} from "./wrangler.ts";

/** Name of the one record a behavior has. */
const RECORD = "deployment";
const PROBE_PAUSE_MS = 2_000;
const PROBE_TIMEOUT_MS = 15_000;

/** The values of the `containers` argument, and the agents each runs. */
export const CONTAINER_CHOICES = {
  none: [],
  claude: ["claude"],
  codex: ["codex"],
  "claude,codex": ["claude", "codex"],
} as const satisfies Record<string, readonly ContainerAgent[]>;
export type ContainerChoice = keyof typeof CONTAINER_CHOICES;

/** Sizes of a container, as Cloudflare names them. */
export const CONTAINER_SIZES = [
  "lite",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
] as const;

/** A deployment's configuration. */
export interface DeploymentGlobals {
  workerName: string;
  agentToken: string;
  accountId?: string;
  apiToken?: string;
  url?: string;
  piModel?: string;
  containers: ContainerChoice;
  containerSize?: typeof CONTAINER_SIZES[number];
  agentInternet: boolean;
  anthropicApiKey?: string;
  anthropicBaseUrl?: string;
  claudeModel?: string;
  openaiApiKey?: string;
  openaiBaseUrl?: string;
  codexModel?: string;
  aiGatewayToken?: string;
}

/** A container application of one agent. */
const ContainerSchema = z.object({
  agent: z.enum(CONTAINER_AGENTS),
  name: z.string(),
  id: z.string(),
  activeInstances: z.number().optional().describe(
    "Instances that run now, which are billed.",
  ),
  createdAt: z.string().optional(),
});
type Container = z.output<typeof ContainerSchema>;

/** An app on Cloudflare, as last seen, with its containers. */
export const DeploymentSchema = DeploymentRecordSchema.extend({
  containers: z.array(ContainerSchema).optional().describe(
    "The Worker's container applications.",
  ),
  removedSecrets: z.array(z.string()).optional().describe(
    "Names of the app's secrets that this deploy removed, because it no longer sets them.",
  ),
});
type DeploymentRecord = z.output<typeof DeploymentSchema>;

/** How each agent in a container reaches its model, by argument and app setting. */
const AGENT_SETTINGS = {
  claude: {
    name: "Claude Code",
    key: ["anthropicApiKey", "ANTHROPIC_API_KEY"],
    baseUrl: ["anthropicBaseUrl", "ANTHROPIC_BASE_URL"],
    model: ["claudeModel", "CLAUDE_MODEL"],
  },
  codex: {
    name: "Codex",
    key: ["openaiApiKey", "OPENAI_API_KEY"],
    baseUrl: ["openaiBaseUrl", "OPENAI_BASE_URL"],
    model: ["codexModel", "CODEX_MODEL"],
  },
} as const;

/**
 * The secrets the app reads other than AGENT_TOKEN. A deploy removes those it
 * does not set, since Wrangler keeps every secret of the version before. No
 * other secret of the Worker is ever removed.
 */
export const OPTIONAL_SECRETS: readonly string[] = [
  ...CONTAINER_AGENTS.map((agent) => AGENT_SETTINGS[agent].key[1]),
  "AI_GATEWAY_TOKEN",
];

/** What a deployment gives the app for its containers. */
export interface ContainerPlan {
  agents: readonly ContainerAgent[];
  vars: Record<string, string | undefined>;
  secrets: Record<string, string>;
}

/**
 * The app's settings for the agents in containers. Throws, before anything is
 * changed, if an agent could not reach its model.
 */
export function planContainers(globals: DeploymentGlobals): ContainerPlan {
  const agents = CONTAINER_CHOICES[globals.containers];
  const gateway = globals.aiGatewayToken;
  const vars: Record<string, string | undefined> = {};
  const secrets: Record<string, string> = {};
  const problems: string[] = [];
  for (const agent of agents) {
    const { name, key, baseUrl, model } = AGENT_SETTINGS[agent];
    const [keyValue, url] = [globals[key[0]], globals[baseUrl[0]]];
    if (!keyValue && !(url && gateway)) {
      problems.push(
        `${name} needs ${key[0]}, or ${baseUrl[0]} with aiGatewayToken.`,
      );
    }
    if (keyValue) secrets[key[1]] = keyValue;
    vars[baseUrl[1]] = url;
    vars[model[1]] = globals[model[0]];
  }
  const viaUrl = agents.some((agent) =>
    globals[AGENT_SETTINGS[agent].baseUrl[0]]
  );
  if (gateway && agents.length && !viaUrl) {
    problems.push(
      "aiGatewayToken goes only to a base URL: set anthropicBaseUrl or openaiBaseUrl to your AI Gateway.",
    );
  }
  if (problems.length) {
    throw new CloudflareAgentsError(
      `${problems.join(" ")} Nothing was changed.`,
    );
  }
  if (gateway && viaUrl) secrets.AI_GATEWAY_TOKEN = gateway;
  if (!agents.length) return { agents, vars: {}, secrets: {} };
  return {
    agents,
    vars: {
      ...vars,
      CONTAINER_PROVIDERS: agents.join(","),
      CONTAINER_SIZE: globals.containerSize,
      CONTAINER_INTERNET: String(globals.agentInternet),
    },
    secrets,
  };
}

/** Swamp's method context, as a deployment uses it. */
export interface DeploymentContext extends BaseContext<DeploymentGlobals> {
  /** Path of a file that ships with the extension. */
  extensionFile(path: string): string;
}

/** Prepares Cloudflare for use from a folder with the app in it. */
export type Connect = (
  dir: string,
  ctx: DeploymentContext,
) => Promise<Cloudflare>;

const connectWrangler: Connect = (dir, { globalArgs, signal }) =>
  Wrangler.install(dir, globalArgs, signal);

const now = (): string => new Date().toISOString();

/** Start of a private folder's name, which goes on with the process's id. */
const FOLDER = "cloudflare-agents-deploy-";

/** A new private folder. Those of processes that were killed are removed. */
async function makeFolder(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: `${FOLDER}${Deno.pid}-` });
  const parent = dir.slice(0, dir.lastIndexOf("/"));
  for await (const { name } of Deno.readDir(parent)) {
    const pid = Number(name.startsWith(FOLDER) && name.split("-")[3]);
    if (!pid || isRunning(pid)) continue;
    await Deno.remove(`${parent}/${name}`, { recursive: true }).catch(() => {});
  }
  return dir;
}

function isRunning(pid: number): boolean {
  try {
    return kill(pid, 0);
  } catch (error) {
    // Another user's process is there too, but may not be asked.
    return (error as { code?: string }).code !== "ESRCH";
  }
}

/** What an app is found to be, next to its address. */
type Health = Pick<
  DeploymentRecord,
  "ready" | "problem" | "protocol" | "providers"
>;

/** The container applications of a Worker's agents, which have its namespaces. */
async function containersOf(
  cloudflare: Cloudflare,
  worker: DeployedWorker,
): Promise<Container[]> {
  const found: Container[] = [];
  for (const agent of CONTAINER_AGENTS) {
    const namespace = worker.namespaces[CONTAINER_CLASSES[agent]];
    const application: ContainerApplication | undefined = namespace
      ? await cloudflare.application(namespace)
      : undefined;
    if (!application) continue;
    const { id, name, activeInstances, createdAt } = application;
    found.push({ agent, id, name, activeInstances, createdAt });
  }
  return found;
}

const names = (containers: Container[]): string =>
  containers.map(({ agent }) => AGENT_SETTINGS[agent].name).join(" and ");

/** One behavior's app on Cloudflare. */
export class Deployment {
  constructor(
    private readonly ctx: DeploymentContext,
    private readonly connect: Connect = connectWrangler,
  ) {}

  /** Upload the app, or a new version of it, and check that it answers. */
  async deploy(
    { takeOver, readyTimeoutMs, dropContainers = false }: {
      takeOver: boolean;
      readyTimeoutMs: number;
      dropContainers?: boolean;
    },
  ): Promise<MethodResult> {
    const { workerName, agentToken, url } = this.ctx.globalArgs;
    const plan = planContainers(this.ctx.globalArgs);
    return await this.#use(async (cloudflare, configure) => {
      if (plan.agents.length) await cloudflare.checkDocker();
      const before = await cloudflare.find(workerName);
      if (before && !this.#isOurs(before) && !takeOver) {
        throw new CloudflareAgentsError(
          `The account already has a Worker named ${workerName}, which this behavior did not make. It is left as it is. Choose another workerName, or set takeOver to replace it.`,
        );
      }
      const running = before ? await containersOf(cloudflare, before) : [];
      const dropped = running.filter(({ agent }) =>
        !plan.agents.includes(agent)
      );
      if (dropped.length && !dropContainers) {
        throw new CloudflareAgentsError(
          `${workerName} runs ${
            names(dropped)
          } in containers, which this deploy would turn off. Their containers would be deleted at once: unfinished runs in them fail, and changes that were not pushed are lost. Their conversations stay in the app and can still be read. Set dropContainers to do it, or set containers to keep them. Nothing was changed.`,
        );
      }
      // A class that exists stays, without a container, with its conversations.
      const kept = CONTAINER_AGENTS.filter((agent) =>
        before?.namespaces[CONTAINER_CLASSES[agent]]
      );
      const secrets = { AGENT_TOKEN: agentToken, ...plan.secrets };
      await configure({
        containers: plan.agents,
        classes: kept,
        vars: plan.vars,
        secrets: Object.keys(secrets),
      });
      this.ctx.logger.info("Deploying {name}", { name: workerName });
      const uploaded = await cloudflare.deploy(secrets);
      const address = url ?? uploaded.urls.find(isSafeUrl);
      for (const { name, id } of dropped) {
        this.ctx.logger.warning("Deleting the container application {name}", {
          name,
        });
        await cloudflare.removeApplication(id);
      }
      // Only now that the version that does without them is live.
      const removed = await this.#removeSecrets(
        cloudflare,
        Object.keys(secrets),
      );
      // Each removal deployed a version of its own.
      const after = plan.agents.length || dropped.length || removed.length
        ? await cloudflare.find(workerName)
        : undefined;
      const versionId = removed.length && after
        ? after.versionId
        : uploaded.versionId;
      const record = {
        workerName,
        status: "deployed" as const,
        url: address,
        versionId,
        deployedAt: now(),
        ...(after && { containers: await containersOf(cloudflare, after) }),
        ...(removed.length && { removedSecrets: removed }),
      };
      // First, so a failure below leaves a record of what is there.
      await this.#save({
        ...record,
        ready: false,
        problem: "It was not checked yet.",
      });
      if (!address) {
        throw await this.#fail(
          record,
          "Wrangler gave it no address. Give the account a workers.dev subdomain, or set url.",
        );
      }
      const health = await this.#untilReady(address, versionId, readyTimeoutMs);
      if (!health.ready) throw await this.#fail(record, health.problem!);
      this.ctx.logger.info("The app answers at {url}", { url: address });
      return { dataHandles: [await this.#save({ ...record, ...health })] };
    });
  }

  /** Look at the Worker and ask the app, and change nothing. */
  async status(): Promise<MethodResult> {
    const { workerName } = this.ctx.globalArgs;
    return await this.#use(async (cloudflare) => {
      const worker = await cloudflare.find(workerName);
      if (!worker) {
        const problem = "Cloudflare has no such Worker. Call deploy.";
        const missing = { workerName, status: "missing" as const };
        return {
          dataHandles: [
            await this.#save({ ...missing, ready: false, problem }),
          ],
        };
      }
      const { versionId, deployedAt } = worker;
      const record = { workerName, versionId, deployedAt };
      if (!this.#isOurs(worker)) {
        const handle = await this.#save({
          ...record,
          status: "foreign",
          ready: false,
          problem: "This behavior did not make this Worker.",
        });
        return { dataHandles: [handle] };
      }
      const url = this.ctx.globalArgs.url ?? (await this.#recorded())?.url;
      const containers = await containersOf(cloudflare, worker);
      const health: Health = url ? await this.#ask(url, versionId) : {
        ready: false,
        problem: "Its address is not on record. Call deploy again.",
      };
      const handle = await this.#save({
        ...record,
        status: "deployed",
        url,
        ...health,
        containers,
      });
      return { dataHandles: [handle] };
    });
  }

  /** Delete the Worker with everything in it, and check that it is gone. */
  async delete(
    { deleteConversations }: { deleteConversations: boolean },
  ): Promise<MethodResult> {
    const { workerName } = this.ctx.globalArgs;
    if (!deleteConversations) {
      throw new CloudflareAgentsError(
        `Deleting ${workerName} also deletes every conversation in it, unfinished runs, and changes that were not pushed. Nothing can bring them back. Set deleteConversations to true to do it.`,
      );
    }
    return await this.#use(async (cloudflare) => {
      const worker = await cloudflare.find(workerName);
      if (worker && !this.#isOurs(worker)) {
        throw new CloudflareAgentsError(
          `This behavior did not make the Worker ${workerName}, so it does not delete it.`,
        );
      }
      if (worker) {
        this.ctx.logger.warning(
          "Deleting {name} with all its conversations",
          { name: workerName },
        );
        // Wrangler's delete leaves them running, and billed.
        for (const { name, id } of await containersOf(cloudflare, worker)) {
          this.ctx.logger.warning("Deleting the container application {name}", {
            name,
          });
          await cloudflare.removeApplication(id);
          if (await cloudflare.application(id)) {
            throw new CloudflareAgentsError(
              `Cloudflare still has the container application ${name} after deleting it. Call delete again.`,
            );
          }
        }
        await this.#removeImages(cloudflare);
        await cloudflare.remove(workerName);
        if (await cloudflare.find(workerName)) {
          throw new CloudflareAgentsError(
            `Cloudflare still has ${workerName} after deleting it. Call delete again.`,
          );
        }
      } else {
        this.ctx.logger.info("{name} is already gone", { name: workerName });
        // Containers and images of this behavior's Worker can outlive it.
        const recorded = await this.#recorded();
        if (recorded?.workerName === workerName) {
          await this.#removeOrphans(cloudflare);
          await this.#removeImages(cloudflare);
        }
      }
      const handle = await this.#save({
        workerName,
        status: "deleted",
        ready: false,
      });
      return { dataHandles: [handle] };
    });
  }

  /**
   * Work in a private folder that is gone afterwards. `configure` writes the
   * app's configuration again, for what is found on Cloudflare.
   */
  async #use<T>(
    work: (
      cloudflare: Cloudflare,
      configure: (settings: Partial<AppSettings>) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const { globalArgs, definition } = this.ctx;
    const extensionFile = (path: string) => this.ctx.extensionFile(path);
    const settingsOf = (settings: Partial<AppSettings>): AppSettings => ({
      workerName: globalArgs.workerName,
      owner: definition.id,
      secrets: ["AGENT_TOKEN"],
      containers: false,
      ...settings,
      vars: { PI_MODEL: globalArgs.piModel, ...settings.vars },
    });
    const dir = await makeFolder();
    try {
      await writeApp(dir, extensionFile, settingsOf({}));
      const configure = (settings: Partial<AppSettings>) =>
        configureApp(dir, extensionFile, settingsOf(settings));
      return await work(await this.connect(dir, this.ctx), configure);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }

  /**
   * Remove the secrets the app reads that the deploy did not set, and say
   * which. Those are all it ever removes.
   */
  async #removeSecrets(
    cloudflare: Cloudflare,
    kept: string[],
  ): Promise<string[]> {
    const { workerName } = this.ctx.globalArgs;
    const stale = (await cloudflare.secretNames(workerName)).filter((name) =>
      OPTIONAL_SECRETS.includes(name) && !kept.includes(name)
    );
    for (const name of stale) {
      this.ctx.logger.warning(
        "Removing the secret {secret} of {name}, which this deploy does not set",
        { secret: name, name: workerName },
      );
      const failure = await cloudflare.removeSecret(workerName, name).then(
        () => undefined,
        (error: Error) => error,
      );
      if (
        failure && (await cloudflare.secretNames(workerName)).includes(name)
      ) {
        throw failure;
      }
    }
    return stale;
  }

  /**
   * Delete the container applications of this behavior's Worker after the
   * Worker went without them, as a delete outside this behavior leaves them.
   * Only those named for this Worker that run a Durable Object's containers.
   */
  async #removeOrphans(cloudflare: Cloudflare): Promise<void> {
    const ours = containerNames(this.ctx.globalArgs.workerName);
    const left = (await cloudflare.listApplications()).filter((
      { name, namespaceId },
    ) => ours.includes(name) && namespaceId);
    for (const { name, id } of left) {
      this.ctx.logger.warning(
        "Deleting the container application {name}, which outlived its Worker",
        { name },
      );
      await cloudflare.removeApplication(id);
      if (await cloudflare.application(id)) {
        throw new CloudflareAgentsError(
          `Cloudflare still has the container application ${name} after deleting it. Call delete again.`,
        );
      }
    }
  }

  /**
   * Delete every tag of the agents' images. Deleting one tag can take others
   * of the same image with it, so the tags are listed again after each.
   */
  async #removeImages(cloudflare: Cloudflare): Promise<void> {
    for (
      const repository of imageRepositories(this.ctx.globalArgs.workerName)
    ) {
      let tags = await cloudflare.imageTags(repository);
      for (let left = tags.length + 2; tags.length; left--) {
        const [tag] = tags;
        if (left <= 0) {
          throw new CloudflareAgentsError(
            `Cloudflare's registry still has ${repository}:${tag} after deleting it. Call delete again.`,
          );
        }
        this.ctx.logger.info("Deleting the image {image}", {
          image: `${repository}:${tag}`,
        });
        const failure = await cloudflare.removeImage(repository, tag).then(
          () => undefined,
          (error: Error) => error,
        );
        tags = await cloudflare.imageTags(repository);
        if (failure && tags.includes(tag)) throw failure;
      }
    }
  }

  #isOurs({ vars }: DeployedWorker): boolean {
    return vars[MARKER] === markerOf(this.ctx.definition.id);
  }

  /** Ask until the new version answers: a new address takes a while. */
  async #untilReady(
    url: string,
    versionId: string,
    timeoutMs: number,
  ): Promise<Health> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const health = await this.#ask(url, versionId);
      const left = deadline - Date.now();
      if (health.ready || left <= 0) return health;
      await pause(Math.min(PROBE_PAUSE_MS, left), this.ctx.signal);
    }
  }

  async #ask(url: string, versionId: string): Promise<Health> {
    const { signal, globalArgs } = this.ctx;
    const client = new AppClient({
      url,
      token: globalArgs.agentToken,
      timeoutMs: PROBE_TIMEOUT_MS,
      signal,
    });
    try {
      const { protocol, version, providers } = await client.info();
      return version === versionId
        ? { ready: true, protocol, providers }
        : { ready: false, problem: "Another version of the app answered." };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof CloudflareAgentsError)) throw error;
      return { ready: false, problem: error.message };
    }
  }

  async #fail(
    record: Omit<DeploymentRecord, "updatedAt" | "ready">,
    problem: string,
  ): Promise<CloudflareAgentsError> {
    await this.#save({ ...record, ready: false, problem });
    return new CloudflareAgentsError(
      `${record.workerName} is deployed, but it is not ready. ${problem} Call status to check again.`,
    );
  }

  async #recorded(): Promise<DeploymentRecord | undefined> {
    const [record] = await this.ctx.readModelData(
      this.ctx.definition.name,
      RECORD,
    );
    return record && DeploymentSchema.parse(record.attributes);
  }

  #save(record: Omit<DeploymentRecord, "updatedAt">): Promise<DataHandle> {
    return this.ctx.writeResource(RECORD, RECORD, {
      ...record,
      updatedAt: now(),
    });
  }
}
