// SPDX-License-Identifier: MIT
/**
 * The one object that knows every launch. It keeps the number of containers
 * within the limit, which Cloudflare does not do for containers of this kind.
 *
 * @module
 */
import { DurableObject } from "cloudflare:workers";
import type {
  LaunchRequest,
  LaunchState,
  Spec,
  WorkerState,
} from "./protocol.ts";
import { KEEP_MS } from "./worker.ts";

interface Stored {
  id: string;
  spec?: Spec;
  createdAt: number;
  deadline?: number;
  /** Set first when a launch is stopped, so that no more of it can start. */
  stopped: boolean;
  workers: WorkerState[];
}

const PURGE_MS = 86_400_000;

const isOver = ({ stopped, spec, workers }: Stored): boolean =>
  (stopped || spec !== undefined) &&
  workers.every(({ state }) => state === "ended");

const describe = (launch: Stored): LaunchState => ({
  id: launch.id,
  spec: launch.spec,
  createdAt: new Date(launch.createdAt).toISOString(),
  deadline: launch.deadline === undefined
    ? undefined
    : new Date(launch.deadline).toISOString(),
  over: isOver(launch),
  workers: launch.workers,
});

export class Pool extends DurableObject<Env> {
  readonly #storage = this.ctx.storage.kv;

  #get(id: string): Stored | undefined {
    return this.#storage.get<Stored>(`launch:${id}`);
  }

  #put(launch: Stored): void {
    this.#storage.put(`launch:${launch.id}`, launch);
  }

  #all(): Stored[] {
    return [...this.#storage.list<Stored>({ prefix: "launch:" })]
      .map(([, launch]) => launch);
  }

  /** Containers that run or may be about to. */
  active(): number {
    return this.#all().flatMap(({ workers }) => workers)
      .filter(({ state }) => state !== "ended").length;
  }

  /** Launches with a container, or all that are remembered. */
  async list(all: boolean): Promise<LaunchState[]> {
    const launches = this.#all().filter((launch) => all || !isOver(launch))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 200);
    return await Promise.all(
      launches.map(async ({ id }) => (await this.read(id))!),
    );
  }

  /** How a launch is. Containers believed to run are asked. */
  async read(id: string): Promise<LaunchState | undefined> {
    const launch = this.#get(id);
    if (!launch) return undefined;
    await Promise.all(launch.workers.map(async (known) => {
      if (known.state === "ended") return;
      const state = await this.#worker(known.id).read();
      if (state) this.#update(id, state);
      // It was never started, and no longer can be after the deadline.
      else if (launch.stopped || Date.now() > launch.deadline!) {
        this.#update(id, { ...known, state: "ended", reason: "start_failed" });
      }
    }));
    return describe(this.#get(id)!);
  }

  /** Start a launch's containers, once for each id. */
  async launch(
    id: string,
    { spec, workers, serveHeaders }: LaunchRequest,
  ): Promise<{ accepted: boolean; launch: LaunchState } | ApiFailure> {
    const known = this.#get(id);
    if (known?.stopped) {
      return refuse(409, "launch_over", "This launch was stopped.");
    }
    if (
      known && (JSON.stringify(known.spec) !== JSON.stringify(spec) ||
        known.workers.map((worker) => worker.id).join() !==
          workers.map((worker) => worker.id).join())
    ) {
      return refuse(
        409,
        "launch_conflict",
        "This launch was asked for with other settings.",
      );
    }
    if (!known) {
      const limit = Number(this.env.MAX_WORKERS);
      const free = limit - await this.#checkedActive();
      // The check above lets other requests in: one could be this very launch.
      if (this.#get(id)) {
        return await this.launch(id, { spec, workers, serveHeaders });
      }
      if (!(workers.length <= free)) {
        return refuse(
          409,
          "pool_full",
          `${workers.length} worker(s) were asked for, and ${
            Math.max(free, 0)
          } of ${limit} are free.`,
        );
      }
      const createdAt = Date.now();
      this.#put({
        id,
        spec,
        createdAt,
        deadline: createdAt + spec.lifetimeMs,
        stopped: false,
        workers: workers.map(({ id }) => ({ id, state: "starting" })),
      });
      await this.#schedulePurge();
    }
    const { deadline } = this.#get(id)!;
    await Promise.all(workers.map(async (worker) => {
      const state = await this.#worker(worker.id).start({
        launchId: id,
        workerId: worker.id,
        spec,
        deadline: deadline!,
        env: {
          SWAMP_ORCHESTRATOR_URL: spec.serveUrl,
          SWAMP_WORKER_TOKEN: worker.workerToken,
          SWAMP_SERVER_TOKEN: worker.serverToken,
          SWAMP_WORKER_MAX_DISPATCHES: String(spec.maxDispatches),
          SWAMP_WORKER_IDLE_TIMEOUT: `${Math.ceil(spec.idleTimeoutMs / 1000)}s`,
          SWAMP_SERVE_EXTRA_HEADERS: serveHeaders ?? "",
        },
      });
      this.#update(id, state);
      // It was stopped while this container was starting.
      if (this.#get(id)!.stopped) await this.#stopWorker(id, worker.id, 0);
    }));
    return { accepted: !known, launch: describe(this.#get(id)!) };
  }

  /**
   * Stop a launch and wait until its containers are gone. An id the app does
   * not know is remembered as stopped, so that a late request cannot start it.
   */
  async stop(id: string, graceMs: number): Promise<LaunchState> {
    const launch = this.#get(id) ??
      { id, createdAt: Date.now(), stopped: true, workers: [] };
    this.#put({ ...launch, stopped: true });
    await this.#schedulePurge();
    await Promise.all(
      launch.workers.filter(({ state }) => state !== "ended")
        .map((worker) => this.#stopWorker(id, worker.id, graceMs)),
    );
    return describe(this.#get(id)!);
  }

  /** A container reports its end. */
  ended(launchId: string, state: WorkerState): void {
    this.#update(launchId, state);
  }

  override async alarm(): Promise<void> {
    for (const launch of this.#all()) {
      if (isOver(launch) && launch.createdAt + KEEP_MS < Date.now()) {
        this.#storage.delete(`launch:${launch.id}`);
      }
    }
    if (this.#all().length > 0) await this.#schedulePurge();
  }

  async #stopWorker(id: string, workerId: string, graceMs: number) {
    const state = await this.#worker(workerId).stop(graceMs);
    // Its container was never asked for. `launch` sees `stopped` if it is now.
    this.#update(
      id,
      state ?? { id: workerId, state: "ended", reason: "stopped" },
    );
  }

  /** Counts again, so that a lost report does not take up a place. */
  async #checkedActive(): Promise<number> {
    await Promise.all(
      this.#all().filter((launch) => !isOver(launch))
        .map((launch) => this.read(launch.id)),
    );
    return this.active();
  }

  #worker(id: string) {
    return this.env.WorkerContainer.getByName(id);
  }

  #update(launchId: string, state: WorkerState): void {
    const launch = this.#get(launchId);
    if (!launch) return;
    this.#put({
      ...launch,
      workers: launch.workers.map((known) =>
        // Reports can overtake each other, and an end is final.
        known.id === state.id && known.state !== "ended" ? state : known
      ),
    });
  }

  async #schedulePurge(): Promise<void> {
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + PURGE_MS);
    }
  }
}

/** An `ApiError` as data: errors lose their class between objects. */
export interface ApiFailure {
  refused: { status: number; code: string; message: string };
}

const refuse = (status: number, code: string, message: string): ApiFailure => ({
  refused: { status, code, message },
});
