// SPDX-License-Identifier: MIT
/**
 * Deploys the agent app that ships with this extension to a Cloudflare account,
 * checks it, and deletes it again.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import type { MethodResult } from "./_lib/context.ts";
import {
  Deployment,
  type DeploymentContext,
  DeploymentSchema,
} from "./_lib/deployments.ts";
import { isSafeUrl } from "./_lib/schemas.ts";

/** Deploys one agent app and keeps track of it. */
export const behavior = {
  type: "@josh/cloudflare-agents/deployment",
  version: "2026.12.17.1",
  globalArguments: z.object({
    workerName: z.string().regex(
      /^[a-z0-9]([a-z0-9-]{0,52}[a-z0-9])?$/,
      "Use up to 54 lower-case letters, digits, and dashes.",
    ).default("swamp-agents").describe(
      "Name of the Worker, which is also the first part of its address.",
    ),
    agentToken: z.string().regex(
      /^[\x21-\x7e]{16,}$/,
      "Use 16 or more printable characters without spaces.",
    ).meta({ sensitive: true }).describe(
      "Token that the app asks of every caller; use a vault reference, and give a runner the same one.",
    ),
    accountId: z.string().regex(
      /^[0-9a-f]{32}$/,
      "Use the account's id of 32 characters.",
    ).optional().describe(
      "Cloudflare account. Needed only if the login has several.",
    ),
    apiToken: z.string().min(1).meta({ sensitive: true }).optional().describe(
      "Cloudflare API token that can edit Workers; use a vault reference. Without it, Wrangler's own login on this machine is used.",
    ),
    url: z.string().refine(
      isSafeUrl,
      "Use an https URL without credentials, query, or fragment.",
    ).optional().describe(
      "Address of the app if it is not the one on workers.dev, such as a custom domain that you set up.",
    ),
    piModel: z.string().min(1).max(256).optional().describe(
      "Workers AI model id for prompts that name none. Defaults to the app's.",
    ),
    containers: z.enum(["none", "claude", "codex", "claude,codex"])
      .default("none").describe(
        "Agents that run in containers. Containers need the Workers Paid plan, and Docker where deploy runs.",
      ),
    containerSize: z.enum([
      "lite",
      "standard-1",
      "standard-2",
      "standard-3",
      "standard-4",
    ]).optional().describe("Size of each container, standard-1 by default."),
    agentInternet: z.boolean().default(false).describe(
      "Let commands in the containers reach the Internet, not only the model.",
    ),
    anthropicApiKey: z.string().min(1).meta({ sensitive: true }).optional()
      .describe(
        "Anthropic API key; use a vault reference. The containers never see it.",
      ),
    anthropicBaseUrl: z.string().refine(
      isSafeUrl,
      "Use an https URL without credentials, query, or fragment.",
    ).optional().describe(
      "Address of Anthropic's API other than its own, such as an AI Gateway's.",
    ),
    claudeModel: z.string().regex(/^[\w.:/@-]{1,128}$/, "Use a model id.")
      .optional().describe(
        "Model of Claude Code for prompts that name none. Defaults to the app's.",
      ),
    openaiApiKey: z.string().min(1).meta({ sensitive: true }).optional()
      .describe(
        "OpenAI API key; use a vault reference. The containers never see it.",
      ),
    openaiBaseUrl: z.string().refine(
      isSafeUrl,
      "Use an https URL without credentials, query, or fragment.",
    ).optional().describe(
      "Address of OpenAI's API other than its own, such as an AI Gateway's.",
    ),
    codexModel: z.string().regex(/^[\w.:/@-]{1,128}$/, "Use a model id.")
      .optional().describe(
        "Model of Codex for prompts that name none. Defaults to the app's.",
      ),
    aiGatewayToken: z.string().min(1).meta({ sensitive: true }).optional()
      .describe(
        "Token of an authenticated AI Gateway at the base URLs; use a vault reference. With it, an agent needs no key of its own.",
      ),
  }),
  resources: {
    deployment: {
      description: "The app on Cloudflare, as last seen",
      schema: DeploymentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    deploy: {
      description: "Upload the app with its token, and check that it answers",
      kind: "create",
      arguments: z.object({
        takeOver: z.boolean().default(false).describe(
          "Replace a Worker of this name that this behavior did not make.",
        ),
        dropContainers: z.boolean().default(false).describe(
          "Turn off agents whose containers run now. Their containers are deleted, with unfinished runs and changes that were not pushed.",
        ),
        readyTimeoutMs: z.number().int().min(1).max(3_600_000)
          .default(180_000).describe(
            "How long the new version may take to answer.",
          ),
      }),
      execute: (
        args: {
          takeOver: boolean;
          readyTimeoutMs: number;
          dropContainers: boolean;
        },
        ctx: DeploymentContext,
      ): Promise<MethodResult> => new Deployment(ctx).deploy(args),
    },
    status: {
      description: "Look at the app on Cloudflare without changing it",
      kind: "read",
      arguments: z.object({}),
      execute: (
        _args: Record<never, never>,
        ctx: DeploymentContext,
      ): Promise<MethodResult> => new Deployment(ctx).status(),
    },
    delete: {
      description:
        "Delete the app, its containers and their images, and every conversation in it, for good",
      // Not "delete": swamp would mark the record deleted and refuse status
      // and deploy until a create. The method records the deletion itself.
      kind: "action",
      arguments: z.object({
        deleteConversations: z.boolean().default(false).describe(
          "Must be true: the conversations, unfinished runs, and unpushed changes in the app go with it, and nothing can bring them back.",
        ),
      }),
      execute: (
        args: { deleteConversations: boolean },
        ctx: DeploymentContext,
      ): Promise<MethodResult> => new Deployment(ctx).delete(args),
    },
  },
};

rejectUnknownArguments(behavior);
