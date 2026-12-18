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
  type ContainerImage,
  containerName,
  MARKER,
  markerOf,
  resolveContainerImage,
  writeApp,
} from "./app_files.ts";
import { AppClient } from "./client.ts";
import { Cf, type Cloudflare, type DeployedWorker } from "./cloudflare.ts";
import { CloudflareAgentsError } from "./errors.ts";
import type { BaseContext, DataHandle, MethodResult } from "./context.ts";
import { pause } from "./pause.ts";
import { DeploymentRecordSchema, isSafeUrl } from "./schemas.ts";

/** Name of the one record a behavior has. */
const RECORD = "deployment";
const PROBE_PAUSE_MS = 2_000;
const PROBE_TIMEOUT_MS = 15_000;

/** A deployment's configuration. */
export interface DeploymentGlobals {
  workerName: string;
  agentToken: string;
  accountId?: string;
  apiToken?: string;
  url?: string;
  piModel?: string;
  artifactsNamespace: string;
  containerImage?: string;
}

/** An app on Cloudflare, as last seen. */
export const DeploymentSchema = DeploymentRecordSchema;
type DeploymentRecord = z.output<typeof DeploymentSchema>;

/** Swamp's method context, as a deployment uses it. */
export interface DeploymentContext extends BaseContext<DeploymentGlobals> {
  /** Path of a file that ships with the extension. */
  extensionFile(path: string): string;
}

/** Prepares Cloudflare for use from a folder with the app in it. */
export type Connect = (
  dir: string,
  ctx: DeploymentContext,
  env: Record<string, string>,
) => Promise<Cloudflare>;

const connectCf: Connect = (dir, { globalArgs, signal }, env) =>
  Cf.install(
    dir,
    { accountId: globalArgs.accountId, apiToken: globalArgs.apiToken },
    env,
    signal,
  );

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

/** One behavior's app on Cloudflare. */
export class Deployment {
  constructor(
    private readonly ctx: DeploymentContext,
    private readonly connect: Connect = connectCf,
  ) {}

  /** Upload the app, or a new version of it, and check that it answers. */
  async deploy(
    { takeOver, readyTimeoutMs }: {
      takeOver: boolean;
      readyTimeoutMs: number;
    },
  ): Promise<MethodResult> {
    const { workerName, agentToken, url } = this.ctx.globalArgs;
    const image = await resolveContainerImage(
      this.ctx.globalArgs.containerImage,
    );
    return await this.#use(image, async (cloudflare) => {
      const before = await cloudflare.find(workerName);
      if (before && !this.#isOurs(before) && !takeOver) {
        throw new CloudflareAgentsError(
          `The account already has a Worker named ${workerName}, which this behavior did not make. It is left as it is. Choose another workerName, or set takeOver to replace it.`,
        );
      }
      this.ctx.logger.info("Deploying {name}", { name: workerName });
      const uploaded = await cloudflare.deploy({ AGENT_TOKEN: agentToken });
      const address = url ?? uploaded.urls.find(isSafeUrl);
      const versionId = uploaded.versionId;
      const record = {
        workerName,
        status: "deployed" as const,
        url: address,
        versionId,
        deployedAt: now(),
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
          "cf gave it no address. Give the account a workers.dev subdomain, or set url.",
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
    return await this.#use(undefined, async (cloudflare) => {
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
      const health: Health = url ? await this.#ask(url, versionId) : {
        ready: false,
        problem: "Its address is not on record. Call deploy again.",
      };
      const handle = await this.#save({
        ...record,
        status: "deployed",
        url,
        ...health,
      });
      return { dataHandles: [handle] };
    });
  }

  /**
   * Delete the container application, its images, and then the Worker with
   * everything in it, and check that it is gone.
   */
  async delete(
    { deleteConversations }: { deleteConversations: boolean },
  ): Promise<MethodResult> {
    const { workerName } = this.ctx.globalArgs;
    if (!deleteConversations) {
      throw new CloudflareAgentsError(
        `Deleting ${workerName} also deletes every conversation in it, unfinished runs, and changes that were not pushed. Nothing can bring them back. Set deleteConversations to true to do it.`,
      );
    }
    return await this.#use(undefined, async (cloudflare) => {
      const { logger } = this.ctx;
      const worker = await cloudflare.find(workerName);
      if (worker && !this.#isOurs(worker)) {
        throw new CloudflareAgentsError(
          `This behavior did not make the Worker ${workerName}, so it does not delete it.`,
        );
      }
      if (worker) {
        logger.warning(
          "Deleting {name} with all its conversations",
          { name: workerName },
        );
        const application = containerName(workerName);
        for (const { id, name } of await cloudflare.applications(application)) {
          await cloudflare.deleteApplication(id);
          logger.info("Deleted the container application {name}", { name });
        }
        const imageName = `${application}-app`;
        const listImages = async () =>
          (await cloudflare.images()).filter(({ name }) =>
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
            await cloudflare.deleteImage(reference);
          } catch (error) {
            // A tag that was listed but is already gone counts as deleted.
            if (
              !(error instanceof CloudflareAgentsError) ||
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
        await cloudflare.remove(workerName);
        if (await cloudflare.find(workerName)) {
          throw new CloudflareAgentsError(
            `Cloudflare still has ${workerName} after deleting it. Call delete again.`,
          );
        }
        logger.info("Deleted the Worker {name}", { name: workerName });
      } else {
        logger.info("{name} is already gone", { name: workerName });
      }
      const handle = await this.#save({
        workerName,
        status: "deleted",
        ready: false,
      });
      return { dataHandles: [handle] };
    });
  }

  /** Work in a private folder that is gone afterwards. */
  async #use<T>(
    image: ContainerImage | undefined,
    work: (cloudflare: Cloudflare) => Promise<T>,
  ): Promise<T> {
    const dir = await makeFolder();
    try {
      await writeApp(dir, (path) => this.ctx.extensionFile(path));
      const env = this.#appEnv(image);
      return await work(await this.connect(dir, this.ctx, env));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }

  /** The app's configuration, passed to `cf` as environment variables. */
  #appEnv(image: ContainerImage | undefined): Record<string, string> {
    const { globalArgs } = this.ctx;
    const env: Record<string, string> = {};
    env.SWAMP_AGENTS_WORKER_NAME = globalArgs.workerName;
    env.SWAMP_AGENTS_ARTIFACTS_NAMESPACE = globalArgs.artifactsNamespace;
    env.SWAMP_AGENTS_MARKER = markerOf(this.ctx.definition.id);
    if (globalArgs.piModel !== undefined) {
      env.SWAMP_AGENTS_PI_MODEL = globalArgs.piModel;
    }
    if (image?.kind === "reference") {
      env.SWAMP_AGENTS_IMAGE_REFERENCE = image.reference;
    } else if (image?.path !== undefined) {
      env.SWAMP_AGENTS_DOCKERFILE = image.path;
    }
    return env;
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
