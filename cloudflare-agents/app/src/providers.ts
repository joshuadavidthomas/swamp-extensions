// SPDX-License-Identifier: MIT
/** Which agents this app runs, from how it was deployed. @module */
import { ApiError, type Provider, type ProviderInfo } from "./protocol.ts";

/** The Durable Object class of each agent. */
export const AGENT_CLASSES = {
  pi: "PiAgent",
  claude: "ClaudeAgent",
  codex: "CodexAgent",
} as const satisfies Record<Provider, string>;

const SETTINGS = {
  claude: {
    name: "Claude Code",
    key: "ANTHROPIC_API_KEY",
    baseUrl: "ANTHROPIC_BASE_URL",
    model: "CLAUDE_MODEL",
  },
  codex: {
    name: "Codex",
    key: "OPENAI_API_KEY",
    baseUrl: "OPENAI_BASE_URL",
    model: "CODEX_MODEL",
  },
} as const;

/** An agent that runs in a container. */
export type ContainerProvider = keyof typeof SETTINGS;

/** How to reach an agent's model. The container never sees any of it. */
export interface ModelConnection {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

/** A container agent's model and how to reach it, if the app has both. */
export function connectionOf(
  env: Env,
  provider: ContainerProvider,
): { defaultModel: string; connection: ModelConnection } | undefined {
  const { key, baseUrl, model } = SETTINGS[provider];
  const on = (env.CONTAINER_PROVIDERS ?? "").split(",").includes(provider);
  const defaultModel = env[model];
  const gateway = env.AI_GATEWAY_TOKEN;
  const hasKey = env[key] || (gateway && env[baseUrl]);
  if (!on || !hasKey || !defaultModel || !env[AGENT_CLASSES[provider]]) {
    return undefined;
  }
  return {
    defaultModel,
    connection: {
      ...(env[key] && { apiKey: env[key] }),
      ...(env[baseUrl] && { baseUrl: env[baseUrl] }),
      ...(gateway && {
        headers: { "cf-aig-authorization": `Bearer ${gateway}` },
      }),
    },
  };
}

/** Every agent the app runs now. */
export function providersOf(
  env: Env,
): Partial<Record<Provider, ProviderInfo>> {
  const inContainers = (["claude", "codex"] as const).flatMap((provider) => {
    const found = connectionOf(env, provider);
    return found ? [[provider, { defaultModel: found.defaultModel }]] : [];
  });
  return {
    pi: { defaultModel: env.PI_MODEL },
    ...Object.fromEntries(inContainers),
  };
}

/** What a prompt for an agent gets that this app does not run. */
export function providerOff(provider: ContainerProvider): ApiError {
  const { name, key } = SETTINGS[provider];
  return new ApiError(
    409,
    "provider_off",
    `This app does not run ${name}. It needs to be deployed with containers, which the Workers Paid plan has, and with ${key}.`,
  );
}
