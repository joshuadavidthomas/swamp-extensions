// SPDX-License-Identifier: MIT
/** Bindings of `wrangler.json`, written by hand so that Swamp can check them. */
import type * as Main from "./index.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      AI: Ai;
      VERSION: WorkerVersionMetadata;
      PI_MODEL: string;
      /** A secret, so it can be missing. */
      AGENT_TOKEN?: string;
      /**
       * "true" lets an operation use a Git server on this machine over plain
       * HTTP. Only for development: `wrangler dev --var ALLOW_LOCAL_REMOTES:true`.
       */
      ALLOW_LOCAL_REMOTES?: string;
      PiAgent: DurableObjectNamespace;

      // Only in an app that is deployed with containers:

      /** Agents to run in containers, such as `claude,codex`. */
      CONTAINER_PROVIDERS?: string;
      /** Size of a container, such as `standard-1`. */
      CONTAINER_SIZE?: string;
      /** "true" gives the containers the Internet. */
      CONTAINER_INTERNET?: string;
      CLAUDE_MODEL?: string;
      CODEX_MODEL?: string;
      /** Other addresses than the providers' own, such as an AI Gateway. */
      ANTHROPIC_BASE_URL?: string;
      OPENAI_BASE_URL?: string;
      /** Secrets. */
      ANTHROPIC_API_KEY?: string;
      OPENAI_API_KEY?: string;
      AI_GATEWAY_TOKEN?: string;
      ClaudeAgent?: DurableObjectNamespace;
      CodexAgent?: DurableObjectNamespace;
    }

    interface GlobalProps {
      mainModule: typeof Main;
    }
  }

  interface Env extends Cloudflare.Env {}
}
