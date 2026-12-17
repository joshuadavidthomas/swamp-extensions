// SPDX-License-Identifier: MIT
/** Bindings of `wrangler.json`, written by hand so that Swamp can check them. */
declare namespace Cloudflare {
  interface Env {
    AI: Ai;
    PI_MODEL: string;
    /** A secret, so it can be missing. */
    AGENT_TOKEN?: string;
    /**
     * "true" lets an operation use a Git server on this machine over plain
     * HTTP. Only for development: `wrangler dev --var ALLOW_LOCAL_REMOTES:true`.
     */
    ALLOW_LOCAL_REMOTES?: string;
    PiAgent: DurableObjectNamespace;
  }
}

interface Env extends Cloudflare.Env {}
