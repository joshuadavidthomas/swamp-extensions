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
      "Cloudflare API token that can edit Workers and Containers; use a vault reference. Without it, cf's own login on this machine is used.",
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
    artifactsNamespace: z.string().regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/,
      "Use 2 to 63 letters, digits, dots, underscores, or dashes, starting with a letter or digit.",
    ).default("default").describe(
      "Artifacts namespace where the app's binding finds the repos runs work on.",
    ),
    containerImage: z.string().min(1).max(1024).optional().describe(
      "Path to your own Dockerfile, or a prebuilt image reference. Defaults to the Dockerfile that ships with the extension.",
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
        readyTimeoutMs: z.number().int().min(1).max(3_600_000)
          .default(180_000).describe(
            "How long the new version may take to answer.",
          ),
      }),
      execute: (
        args: {
          takeOver: boolean;
          readyTimeoutMs: number;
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
      description: "Delete the app and every conversation in it, for good",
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
