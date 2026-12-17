// SPDX-License-Identifier: MIT
/**
 * The life of one launch, and how a later call picks it up.
 *
 * In Swamp's default datastore a method's data is committed only when the
 * method ends, so a killed process leaves no record of a launch. The launch's
 * id is therefore computed from what is already committed: the next call gets
 * the same id and finds the launch in the app.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { AppClient } from "./client.ts";
import {
  type BehaviorContext,
  type DataHandle,
  type Host,
  now,
  thisProcess,
} from "./context.ts";
import {
  PoolError,
  ServeConfigError,
  UnavailableError,
  WorkerFailedError,
} from "./errors.ts";
import { pause } from "./pause.ts";
import {
  DeploymentSchema,
  type Info,
  type LaunchRecord,
  LaunchRecordSchema,
  type LaunchState,
  type Spec,
  type WorkerState,
} from "./schemas.ts";
import { checkServe } from "./serve.ts";
import { Tokens } from "./tokens.ts";

/** Label that every worker of a launch has, with the launch's name. */
export const LAUNCH_LABEL = "launch";
const POLL_MS = 1_000;
/** Launches with one name that are looked through for the current one. */
const MAX_CHAIN = 200;
/** Limit for cleaning up. After a cancel Swamp waits only a few seconds. */
const CLEANUP_MS = 30_000;

/** Most workers of one launch; Swamp limits the calls that mint tokens. */
export const MAX_LAUNCH_WORKERS = 10;

/** What `launch` takes. */
export interface LaunchArgs {
  name: string;
  workers: number;
  maxDispatches: number;
  labels: Record<string, string>;
  instance: Spec["instance"];
  idleTimeoutMs: number;
  lifetimeMs: number;
  waitTimeoutMs: number;
}

/** What is the same for every attempt at one launch. */
interface Plan {
  client: AppClient;
  info: Info;
  spec: Spec;
  /** Number of workers. */
  count: number;
  labels: Record<string, string>;
  waitTimeoutMs: number;
}

/** Also the name of the worker's enrollment token, and so of the worker. */
const workerId = (launchId: string, number: number) => `${launchId}-${number}`;

const ConnectedSchema = z.object({
  tokenName: z.string(),
  status: z.string(),
  swampVersion: z.string().optional(),
});

type Connected = z.output<typeof ConnectedSchema>;

async function hash(...parts: (string | undefined)[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest).toHex().slice(0, 20);
}

/** Say what ended a worker, and what to do about it. */
export function explain(worker: WorkerState, serveUrl: string): string {
  switch (worker.reason) {
    case "not_isolated":
      return "The container gives agents more power than the image can take away, so it did not start the worker. No token was used. This is a fault of the image on Cloudflare; please report it.";
    case "serve_unreachable":
      return `The container could not reach ${serveUrl}. Check serveUrl, and that Cloudflare can reach it.`;
    case "not_a_serve":
      return `${serveUrl} answers, but it is not swamp serve. Check serveUrl.`;
    case "serve_without_auth":
      return `swamp serve at ${serveUrl} accepts anyone as an administrator, so an agent could control it. Start it with --auth-mode token or oauth.`;
    case "serve_behind_login":
      return `Something in front of ${serveUrl} asks for a login. Set serveHeaders to what it accepts, such as the two headers of a Cloudflare Access service token.`;
    case "token_refused":
      return `${serveUrl} refused the worker's tokens, which this serve minted. Check that serveUrl leads to this serve.`;
    case "label_conflict":
      return `${serveUrl} refused the worker's labels.`;
    case "protocol_mismatch":
      return "The worker and serve have incompatible Swamp versions. Run deploy.";
    case "not_enrolled":
      return `The worker could not enroll with ${serveUrl}. Cloudflare's logs of the container say why.`;
    case "start_failed":
      return `Cloudflare could not start the container: ${
        worker.detail ?? "no reason given"
      }.`;
    case "finished":
      return "The worker ended before it was used. Its idle timeout may be too short.";
    case "expired":
      return "The worker reached the end of its lifetime.";
    case "stopped":
      return "The launch was stopped.";
    default:
      return `The container ended unexpectedly (${
        worker.exitCode === undefined
          ? worker.detail ?? worker.reason ?? "unknown"
          : `exit code ${worker.exitCode}`
      }).`;
  }
}

/** The launches of one behavior, and the app that runs them. */
export class Launches {
  readonly #tokens: Tokens;

  constructor(
    private readonly ctx: BehaviorContext,
    private readonly host: Host = thisProcess,
  ) {
    this.#tokens = new Tokens(ctx);
  }

  /** The app's address: the configured one, or where `deploy` put it. */
  async url(): Promise<string> {
    const { url } = this.ctx.globalArgs;
    if (url) return url.replace(/\/+$/, "");
    const [deployment] = await this.#read("deployment", DeploymentSchema);
    if (deployment?.status !== "deployed") {
      throw new PoolError(
        "There is no pool app yet. Run deploy, or set url to one.",
      );
    }
    return deployment.url;
  }

  /** A client for the app. Cleanup passes its own signal. */
  async client(signal = this.ctx.signal): Promise<AppClient> {
    const { token, timeoutMs } = this.ctx.globalArgs;
    return new AppClient({ url: await this.url(), token, timeoutMs, signal });
  }

  /** Start workers, wait until all are idle, and record the launch. */
  async launch(args: LaunchArgs): Promise<DataHandle> {
    const { ctx } = this;
    const { name, workers: count, waitTimeoutMs } = args;
    const { instance, maxDispatches, idleTimeoutMs, lifetimeMs } = args;
    const { serveUrl } = ctx.globalArgs;
    const version = await checkServe(this.host, ctx.repoDir);
    const client = await this.client();
    const info = await client.info();
    if (info.swampVersion !== version) {
      throw new ServeConfigError(
        `swamp serve is version ${version} and the worker image has ${info.swampVersion}. They must be the same: run deploy.`,
      );
    }
    const spec: Spec = {
      name,
      serveUrl,
      instance,
      maxDispatches,
      idleTimeoutMs,
      lifetimeMs,
    };
    const plan: Plan = {
      client,
      info,
      spec,
      count,
      labels: { ...args.labels, [LAUNCH_LABEL]: name },
      waitTimeoutMs,
    };
    const { id, state, record } = await this.#current(client, name);
    if (!state) return await this.#attempt(plan, id);
    this.#assertSame(state, spec, count);
    if (record) {
      ctx.logger.info("{name} is already running", { name });
      return await this.#save({ ...record, workers: state.workers });
    }
    ctx.logger.info("Picking up {name}, which a killed process launched", {
      name,
    });
    try {
      return await this.#attempt(plan, id, state);
    } catch (error) {
      // Serve may have lost the tokens with the process that minted them.
      if (!(error instanceof WorkerFailedError)) throw error;
      ctx.logger.info("Its workers cannot be used, so it starts again");
      return await this.#attempt(plan, (await this.#current(client, name)).id);
    }
  }

  /** Bring one launch to where its workers can be used, or leave nothing. */
  async #attempt(
    plan: Plan,
    id: string,
    state?: LaunchState,
  ): Promise<DataHandle> {
    const { info, spec: { name, lifetimeMs }, labels } = plan;
    const workerIds = Array.from(
      { length: plan.count },
      (_, index) => workerId(id, index + 1),
    );
    const record = {
      name,
      launchId: id,
      url: await this.url(),
      labels,
      swampVersion: info.swampVersion,
      codexVersion: info.codexVersion,
      claudeVersion: info.claudeVersion,
      createdAt: state?.createdAt ?? now(),
    };
    try {
      if (!state) await this.#start(plan, id, workerIds);
      const { workers, deadline } = await this.#wait(plan, id, workerIds);
      return await this.#save({
        ...record,
        status: "running",
        workers,
        deadline,
      });
    } catch (error) {
      const left = await this.#abandon(id, workerIds);
      await this.#save({
        ...record,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        workers: left?.workers ?? [],
        deadline: left?.deadline,
      });
      if (left || this.ctx.signal.aborted || !(error instanceof Error)) {
        throw error;
      }
      throw new PoolError(
        `${error.message} The app could not be told to stop the launch either: run stop for "${name}", or its containers end by themselves after ${lifetimeMs} ms at the latest.`,
      );
    }
  }

  async #start(
    { client, spec, labels }: Plan,
    id: string,
    workerIds: string[],
  ): Promise<void> {
    const { serveHeaders = {} } = this.ctx.globalArgs;
    const workers = [];
    for (const workerId of workerIds) {
      workers.push(
        await this.#tokens.mint(workerId, {
          // Cloudflare's own limit comes first, unless it fails.
          durationMs: spec.lifetimeMs + 60_000,
          labels,
        }),
      );
    }
    await client.launch(id, {
      spec,
      workers,
      serveHeaders: Object.entries(serveHeaders)
        .map(([name, value]) => `${name}: ${value}`).join("\n"),
    });
    this.ctx.logger.info(
      "Cloudflare is starting {count} worker(s) for {name}",
      {
        count: workers.length,
        name: spec.name,
      },
    );
  }

  /** Wait until serve has every worker, or one of them has ended. */
  async #wait(
    { client, info, waitTimeoutMs }: Plan,
    id: string,
    workerIds: string[],
  ): Promise<LaunchState> {
    const { signal, globalArgs: { serveUrl } } = this.ctx;
    const deadline = Date.now() + waitTimeoutMs;
    while (true) {
      const connected = await this.#connected(workerIds);
      const state = await client.read(id);
      if (!state) throw new WorkerFailedError("The app lost the launch.");
      const ended = state.workers.find((worker) => worker.state === "ended");
      if (ended) throw new WorkerFailedError(explain(ended, serveUrl));
      const other = connected.find((worker) =>
        worker.swampVersion !== info.swampVersion
      );
      if (other) {
        throw new WorkerFailedError(
          `The worker runs swamp ${other.swampVersion} and serve runs ${info.swampVersion}. Run deploy.`,
        );
      }
      const missing = workerIds.length - connected.length;
      if (missing === 0) return state;
      if (Date.now() > deadline) {
        throw new WorkerFailedError(
          `${missing} of ${workerIds.length} worker(s) did not connect to ${serveUrl} within ${waitTimeoutMs} ms.`,
        );
      }
      await pause(POLL_MS, signal);
    }
  }

  /** Those of the workers that serve has, as it records them itself. */
  async #connected(workerIds: string[]): Promise<Connected[]> {
    const records = await this.ctx.queryData('modelType == "swamp/worker"');
    return records.flatMap(({ attributes }) =>
      ConnectedSchema.safeParse(attributes).data ?? []
    ).filter(({ tokenName, status }) =>
      workerIds.includes(tokenName) && ["idle", "busy"].includes(status)
    );
  }

  /** Leave nothing of a failed launch; undefined when the app does not answer. */
  async #abandon(
    id: string,
    workerIds: string[],
  ): Promise<LaunchState | undefined> {
    let left: LaunchState | undefined;
    try {
      // The method's own signal may be what ended it.
      const client = await this.client(AbortSignal.timeout(CLEANUP_MS));
      left = await client.stop(id, 0);
    } catch (error) {
      this.ctx.logger.warning("Could not stop the launch: {error}", {
        error: String(error),
      });
    }
    for (const workerId of workerIds) await this.#tokens.remove(workerId);
    return left;
  }

  /** Stop the launch with this name. Stopping one that is over is fine. */
  async stop(name: string, graceMs: number): Promise<DataHandle[]> {
    const client = await this.client();
    const { id, state, record } = await this.#current(client, name);
    if (state) return [await this.#stop(client, id, name, graceMs, record)];
    const recorded = await this.#recorded(name);
    if (!recorded) {
      // A process can be killed between minting tokens and asking the app.
      for (let count = 1; count <= MAX_LAUNCH_WORKERS; count++) {
        await this.#tokens.remove(workerId(id, count));
      }
      this.ctx.logger.info("There is no launch {name} to stop", { name });
      return [];
    }
    // Its workers have ended by themselves, but their tokens remain.
    const known = await client.read(recorded.launchId);
    return [await this.#stopped(recorded, known)];
  }

  /** Stop everything the app runs, whoever launched it. */
  async stopAll(graceMs: number): Promise<DataHandle[]> {
    const client = await this.client();
    const handles = await Promise.all(
      (await client.launches()).map(async ({ id, spec }) => {
        const name = spec?.name ?? id;
        const record = await this.#recorded(name);
        return await this.#stop(client, id, name, graceMs, record);
      }),
    );
    this.ctx.logger.info("Stopped {count} launch(es)", {
      count: handles.length,
    });
    return handles;
  }

  async #stop(
    client: AppClient,
    id: string,
    name: string,
    graceMs: number,
    recorded: LaunchRecord | undefined,
  ): Promise<DataHandle> {
    const state = await client.stop(id, graceMs);
    if (!state.over) {
      throw new UnavailableError(
        `A container of "${name}" is still running. Run stop again.`,
      );
    }
    if (recorded?.launchId === id) return await this.#stopped(recorded, state);
    // A killed process launched it.
    const info = await client.info();
    return await this.#stopped({
      name,
      launchId: id,
      url: await this.url(),
      labels: { [LAUNCH_LABEL]: name },
      status: "running",
      workers: [],
      swampVersion: info.swampVersion,
      codexVersion: info.codexVersion,
      claudeVersion: info.claudeVersion,
      createdAt: state.createdAt,
      updatedAt: now(),
    }, state);
  }

  async #stopped(
    record: LaunchRecord,
    state: LaunchState | undefined,
  ): Promise<DataHandle> {
    const workers = state?.workers ?? record.workers;
    if (record.status === "running") {
      for (const { id } of workers) await this.#tokens.remove(id);
    }
    const status = record.status === "failed" ? "failed" : "stopped";
    return await this.#save({ ...record, status, workers });
  }

  /**
   * The running launch with this name, or the id that the next one gets. Every
   * id follows from the one before it, starting at the recorded one. A launch
   * without a record was started by a process that was killed.
   */
  async #current(
    client: AppClient,
    name: string,
  ): Promise<{ id: string; state?: LaunchState; record?: LaunchRecord }> {
    const record = await this.#recorded(name);
    let id = record?.launchId;
    if (id) {
      const state = await client.read(id);
      if (state && !state.over) return { id, state, record };
    }
    for (let count = 0; count < MAX_CHAIN; count++) {
      id = `l${await hash(this.ctx.definition.id, name, id)}`;
      const state = await client.read(id);
      if (!state) return { id };
      if (!state.over) return { id, state };
      for (const worker of state.workers) await this.#tokens.remove(worker.id);
    }
    throw new PoolError(`Too many launches are called "${name}".`);
  }

  #assertSame(state: LaunchState, spec: Spec, workers: number): void {
    const keys = Object.keys(spec) as (keyof Spec)[];
    const same = state.workers.length === workers &&
      keys.every((key) => state.spec?.[key] === spec[key]);
    if (!same) {
      throw new PoolError(
        `"${spec.name}" is already running with other settings. Stop it first, or use another name.`,
      );
    }
  }

  async #recorded(name: string): Promise<LaunchRecord | undefined> {
    const records = await this.#read("launch", LaunchRecordSchema);
    const url = await this.url();
    return records.find((record) => record.name === name && record.url === url);
  }

  async #read<S extends z.ZodType>(
    spec: string,
    schema: S,
  ): Promise<z.output<S>[]> {
    const { definition } = this.ctx;
    return (await this.ctx.readModelData(definition.name, spec))
      .map(({ attributes }) => schema.parse(attributes));
  }

  async #save(record: Omit<LaunchRecord, "updatedAt">): Promise<DataHandle> {
    return await this.ctx.writeResource("launch", `launch-${record.name}`, {
      ...record,
      updatedAt: now(),
    });
  }
}

/** What the app runs, for `status`. */
export async function readStatus(
  launches: Launches,
): Promise<Info & { url: string; launches: LaunchState[] }> {
  const client = await launches.client();
  return {
    ...await client.info(),
    url: await launches.url(),
    launches: await client.launches(),
  };
}
