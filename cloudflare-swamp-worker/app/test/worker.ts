// SPDX-License-Identifier: MIT
/** The app with fake containers, which each test tells how to end. @module */
import { WorkerContainer as RealWorkerContainer } from "../src/worker.ts";

export { Pool } from "../src/pool.ts";
export { default } from "../src/index.ts";

/** Stands in for one container. It lives on when its object is restarted. */
export class FakeContainer {
  running = false;
  readonly images = { worker: "image" };
  starts: ContainerStartupOptions[] = [];
  signals: number[] = [];
  destroyed = 0;
  inactivityTimeouts: number[] = [];
  /** Whether SIGTERM makes it exit. */
  obedient = true;
  failStart = false;
  #exit = Promise.withResolvers<void>();

  start(options: ContainerStartupOptions): void {
    if (this.failStart) throw new Error("no such image");
    this.starts.push(options);
    this.running = true;
  }

  /** Only the newest watcher counts: the others went with their objects. */
  monitor(): Promise<void> {
    this.#exit = Promise.withResolvers<void>();
    return this.#exit.promise;
  }

  exit(exitCode: number | undefined): void {
    this.running = false;
    if (exitCode === 0) this.#exit.resolve();
    else this.#exit.reject(Object.assign(new Error("exited"), { exitCode }));
  }

  signal(signal: number): void {
    this.signals.push(signal);
    if (this.obedient) this.exit(0);
  }

  destroy(): Promise<void> {
    this.destroyed++;
    this.exit(137);
    return Promise.resolve();
  }

  setInactivityTimeout(ms: number): Promise<void> {
    this.inactivityTimeouts.push(ms);
    return Promise.resolve();
  }
}

const containers = new Map<string, FakeContainer>();

/** The container of one worker. */
export function container(workerId: string): FakeContainer {
  const known = containers.get(workerId) ?? new FakeContainer();
  containers.set(workerId, known);
  return known;
}

export class WorkerContainer extends RealWorkerContainer {
  protected override get container(): Container {
    const fake: Partial<Container> = container(this.ctx.id.name!);
    return fake as Container;
  }
}
