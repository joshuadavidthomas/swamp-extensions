// SPDX-License-Identifier: MIT
/** One container with one swamp worker in it, for one launch. @module */
import { DurableObject } from "cloudflare:workers";
import { STARTUP_EXITS } from "./exits.ts";
import type { Reason, Spec, WorkerState } from "./protocol.ts";

/** How long an ended worker can still be asked about. */
export const KEEP_MS = 7 * 86_400_000;
/** Longest pause between two looks at a running container. */
const CHECK_MS = 60_000;
const SIGTERM = 15;

export interface StartRequest {
  launchId: string;
  workerId: string;
  spec: Spec;
  deadline: number;
  /** Has the tokens, so it is never stored. */
  env: Record<string, string>;
}

interface Stored {
  launchId: string;
  workerId: string;
  deadline: number;
  state: WorkerState["state"];
  /** Set before the app ends the container itself. */
  stopReason?: "stopped" | "expired";
  reason?: Reason;
  exitCode?: number;
  detail?: string;
  endedAt?: number;
}

/** What `monitor()` rejects with; its type is not in the Workers types. */
interface ExitError {
  exitCode?: number;
  message?: string;
}

export class WorkerContainer extends DurableObject<Env> {
  #stored: Stored | undefined;
  /** Settles once the end of the container is recorded. */
  #ended: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#stored = await ctx.storage.get<Stored>("worker");
      if (!this.#stored || this.#stored.state === "ended") return;
      // This object was restarted. Its container may have gone on without it.
      if (this.container.running) {
        this.#watch();
        await this.#keepAlive(this.#stored.deadline);
      } else {
        await this.#end(this.#stored.stopReason ?? "lost");
      }
    });
  }

  /** Tests put a fake one here. */
  protected get container(): Container {
    if (!this.ctx.container) throw new Error("This class has no container.");
    return this.ctx.container;
  }

  /** Start the container, once. Asking again only tells how it is. */
  async start(request: StartRequest): Promise<WorkerState> {
    const { launchId, workerId, spec, deadline, env } = request;
    if (this.#stored) return this.#state(this.#stored);
    // Recorded first, with an alarm: a container that nobody knows of could
    // run forever.
    await this.#save({ launchId, workerId, deadline, state: "starting" });
    await this.#setAlarm(deadline);
    try {
      this.container.start({
        image: this.container.images.worker,
        instance: spec.instance,
        enableInternet: true,
        env,
        labels: { launch: launchId, worker: workerId },
      });
      this.#watch();
      await this.#keepAlive(deadline);
      if (this.#stored!.state === "starting") {
        await this.#save({ ...this.#stored!, state: "running" });
      }
    } catch (error) {
      await this.#end("start_failed", error as ExitError);
    }
    return this.#state(this.#stored!);
  }

  /**
   * End the container and wait until it is gone. `graceMs` lets the worker
   * hand back a step it is running; without it the container is destroyed.
   */
  async stop(graceMs: number): Promise<WorkerState | undefined> {
    if (!this.#stored) return undefined;
    await this.#finish("stopped", graceMs);
    return this.#state(this.#stored);
  }

  read(): WorkerState | undefined {
    return this.#stored && this.#state(this.#stored);
  }

  override async alarm(): Promise<void> {
    if (!this.#stored) return;
    const { state, deadline, endedAt = 0 } = this.#stored;
    if (state === "ended") {
      if (Date.now() < endedAt + KEEP_MS) {
        await this.ctx.storage.setAlarm(endedAt + KEEP_MS);
      } else {
        this.#stored = undefined;
        await this.ctx.storage.deleteAll();
      }
    } else if (Date.now() >= deadline) {
      await this.#finish("expired", 0);
    } else {
      await this.#setAlarm(deadline);
    }
  }

  async #finish(reason: "stopped" | "expired", graceMs: number): Promise<void> {
    if (this.#stored!.state === "ended") return;
    await this.#save({
      ...this.#stored!,
      state: "stopping",
      stopReason: this.#stored!.stopReason ?? reason,
    });
    if (graceMs > 0 && this.container.running) {
      this.container.signal(SIGTERM);
      await Promise.race([this.#ended, scheduler.wait(graceMs)]);
    }
    if (this.container.running) await this.container.destroy();
    await Promise.race([this.#ended, scheduler.wait(5_000)]);
    await this.#end(this.#stored!.stopReason!);
  }

  #watch(): void {
    this.#ended = this.container.monitor().then(
      () => this.#end("finished"),
      (error: ExitError) => this.#endWith(error),
    );
  }

  async #endWith(error: ExitError): Promise<void> {
    const { exitCode } = error;
    const startup = STARTUP_EXITS.get(exitCode ?? 0);
    if (startup) return await this.#end(startup, error);
    if (exitCode !== undefined) return await this.#end("failed", error);
    const neverRan = this.#stored?.state === "starting";
    await this.#end(neverRan ? "start_failed" : "lost", error);
  }

  async #end(reason: Reason, error: ExitError = {}): Promise<void> {
    const stored = this.#stored;
    if (!stored || stored.state === "ended") return;
    await this.#save({
      ...stored,
      state: "ended",
      // A container the app ended has no reason of its own.
      reason: stored.stopReason ?? reason,
      exitCode: error.exitCode ?? (reason === "finished" ? 0 : undefined),
      detail: stored.stopReason ? undefined : error.message?.slice(0, 300),
      endedAt: Date.now(),
    });
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    try {
      const pool = this.env.Pool.getByName("pool");
      await pool.ended(stored.launchId, this.#state(this.#stored!));
    } catch {
      // The pool asks again before it relies on what it knows.
    }
  }

  /** Without this the container ends soon after this object goes idle. */
  async #keepAlive(deadline: number): Promise<void> {
    await this.container.setInactivityTimeout(
      Math.max(deadline - Date.now(), 1_000),
    );
  }

  async #setAlarm(deadline: number): Promise<void> {
    await this.ctx.storage.setAlarm(Math.min(deadline, Date.now() + CHECK_MS));
  }

  async #save(stored: Stored): Promise<void> {
    this.#stored = stored;
    await this.ctx.storage.put("worker", stored);
  }

  #state(stored: Stored): WorkerState {
    const { workerId: id, state, reason, exitCode, detail, endedAt } = stored;
    return {
      id,
      state,
      reason,
      exitCode,
      detail,
      endedAt: endedAt === undefined
        ? undefined
        : new Date(endedAt).toISOString(),
    };
  }
}
