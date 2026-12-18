// SPDX-License-Identifier: MIT
/** Bindings of `wrangler.json`, written by hand so that Swamp can check them. */
import type * as Main from "./index.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      AI: Ai;
      VERSION: WorkerVersionMetadata;
      PI_MODEL: string;
      /** The Artifacts namespace where code repos live. */
      ARTIFACTS: Artifacts;
      /** A secret, so it can be missing. */
      AGENT_TOKEN?: string;
      /** Dynamic Workers for codemode and worker-shell. */
      LOADER: WorkerLoader;
      PiAgent: DurableObjectNamespace;
    }

    interface GlobalProps {
      mainModule: typeof Main;
    }
  }

  interface Env extends Cloudflare.Env {}
}
