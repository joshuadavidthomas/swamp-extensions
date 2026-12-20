// SPDX-License-Identifier: MIT
/** Bindings of `cloudflare.config.ts`, written by hand so that Swamp can check them. */
import type * as Main from "./index.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Marks this Worker as one that the pool behavior may replace or delete. */
      APP: string;
      /** Versions in the image. */
      SWAMP_VERSION: string;
      CODEX_VERSION: string;
      CLAUDE_VERSION: string;
      /** Most containers at a time, as a number. */
      MAX_WORKERS: string;
      /** A secret, so it can be missing. */
      POOL_TOKEN?: string;
      Pool: DurableObjectNamespace<Main.Pool>;
      WorkerContainer: DurableObjectNamespace<Main.WorkerContainer>;
    }

    interface GlobalProps {
      mainModule: typeof Main;
    }
  }

  interface Env extends Cloudflare.Env {}
}
