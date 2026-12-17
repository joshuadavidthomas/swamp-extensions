// SPDX-License-Identifier: MIT
/** Bindings of `wrangler.json`, written by hand so that Swamp can check them. */
declare namespace Cloudflare {
  interface Env {
    AI: Ai;
    PI_MODEL: string;
    /** A secret, so it can be missing. */
    AGENT_TOKEN?: string;
    PiAgent: DurableObjectNamespace;
  }
}

interface Env extends Cloudflare.Env {}
