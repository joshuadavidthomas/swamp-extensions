// SPDX-License-Identifier: MIT
/**
 * The two tokens of each worker: one to enroll, once, and one to get through
 * serve's sign-in, without any grants. Swamp's own token behaviors mint them
 * and put their secrets in a vault. From there they go to the app and nowhere
 * else.
 *
 * @module
 */
import type { BehaviorContext, ModelCall } from "./context.ts";
import { PoolError } from "./errors.ts";

/** Both tokens of one worker, named after it. */
export interface WorkerTokens {
  id: string;
  workerToken: string;
  serverToken: string;
}

/** What the tokens of one launch have in common. */
export interface TokenOptions {
  /** Serve disconnects the worker when its token expires. */
  durationMs: number;
  /** Labels the worker gets from its token. It cannot change them. */
  labels: Record<string, string>;
}

const serverTokenName = (workerId: string) => `${workerId}-server`;

/** Definition and vault key of each token of a worker. */
const tokensOf = (workerId: string) => [
  { definition: workerId, key: `worker-token-${workerId}` },
  {
    definition: serverTokenName(workerId),
    key: `server-token-${serverTokenName(workerId)}`,
  },
];

/** Mints and removes the tokens of workers. */
export class Tokens {
  readonly #vault: string;

  constructor(private readonly ctx: BehaviorContext) {
    this.#vault = ctx.globalArgs.tokenVault;
  }

  /** Mint both tokens of a worker, replacing any that a killed run left. */
  async mint(
    id: string,
    { durationMs, labels }: TokenOptions,
  ): Promise<WorkerTokens> {
    const [worker, server] = tokensOf(id);
    const vaultName = this.#vault;
    const principal = `worker:${id}`;
    return {
      id,
      workerToken: await this.#mint(worker, {
        modelType: "swamp/enrollment-token",
        method: "mint",
        arguments: { durationMs, vaultName, maxEnrollments: 1, labels },
      }),
      serverToken: await this.#mint(server, {
        modelType: "swamp/server-token",
        method: "mint",
        arguments: {
          durationMs,
          vaultName,
          principalId: principal,
          principalEmail: principal,
        },
      }),
    };
  }

  async #mint(
    { definition, key }: { definition: string; key: string },
    call: ModelCall,
  ): Promise<string> {
    const { signal } = this.ctx;
    const named = { ...call, name: definition };
    signal.throwIfAborted();
    let minted = await this.ctx.runModel(named);
    if (!minted.ok) {
      signal.throwIfAborted();
      await this.ctx.runModel({ definition, method: "revoke" });
      minted = await this.ctx.runModel(named);
    }
    if (!minted.ok) {
      throw new PoolError(
        `Could not mint a token for a worker: ${minted.error.message}`,
      );
    }
    const secret = await this.ctx.vaultService.get(this.#vault, key);
    return `${definition}.${secret}`;
  }

  /**
   * Revoke a worker's tokens and delete their secrets. It never throws: the
   * tokens also expire, and the first one has been used up. After a cancel
   * Swamp only lets it delete the secrets.
   */
  async remove(id: string): Promise<void> {
    for (const { definition, key } of tokensOf(id)) {
      const revoked = await this.ctx.runModel({ definition, method: "revoke" })
        .catch((error: Error) => ({ ok: false as const, error }));
      const unknown = !revoked.ok && /not found/i.test(revoked.error.message);
      if (!revoked.ok && !unknown && !this.ctx.signal.aborted) {
        this.ctx.logger.warning("Could not revoke the token {name}: {error}", {
          name: definition,
          error: revoked.error.message,
        });
      }
      // Fails when it is gone already.
      await this.ctx.vaultService.delete(this.#vault, key).catch(() => {});
    }
  }
}
