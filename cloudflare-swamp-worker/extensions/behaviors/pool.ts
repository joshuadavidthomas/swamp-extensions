// SPDX-License-Identifier: MIT
/**
 * Runs Swamp workers in Cloudflare Containers, each for one launch. A workflow
 * launches a worker, places steps on it, and stops it; the container ends by
 * itself if the workflow cannot.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  type Host,
  type MethodResult,
  now,
  thisProcess,
} from "./_lib/context.ts";
import { AppDeployment, type DeployOptions } from "./_lib/deployment.ts";
import { PoolError } from "./_lib/errors.ts";
import {
  LAUNCH_LABEL,
  type LaunchArgs,
  Launches,
  MAX_LAUNCH_WORKERS,
  readStatus,
} from "./_lib/launches.ts";
import {
  DeploymentSchema,
  INSTANCES,
  isSafeServeUrl,
  isSafeUrl,
  LaunchRecordSchema,
  MAX_LIFETIME_MS,
  StatusSchema,
} from "./_lib/schemas.ts";

interface StopArgs {
  name?: string;
  all: boolean;
  graceMs: number;
}

async function deploy(
  options: DeployOptions,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const deployed = await new AppDeployment(ctx).deploy(options);
  const record = { ...deployed, updatedAt: now() };
  ctx.logger.info("The pool app answers at {url}", { url: record.url });
  return {
    dataHandles: [await ctx.writeResource("deployment", "deployment", record)],
  };
}

async function remove(
  { force }: { force: boolean },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const deployment = new AppDeployment(ctx);
  try {
    // Resolve credentials first, so a login problem fails before anything else.
    await deployment.ready();
    if (!force) {
      const [last] = await ctx.readModelData(ctx.definition.name, "deployment");
      const record = DeploymentSchema.safeParse(last?.attributes).data;
      // An app this behavior already deleted has no workers to ask about.
      if (record?.status !== "deleted") await assertIdle(ctx);
    }
    const existed = await deployment.delete();
    if (!existed) {
      ctx.logger.info("There is no app {name} in this account", {
        name: ctx.globalArgs.appName,
      });
    }
    const [last] = await ctx.readModelData(ctx.definition.name, "deployment");
    const record = DeploymentSchema.safeParse(last?.attributes).data;
    if (!record) return { dataHandles: [] };
    return {
      dataHandles: [
        await ctx.writeResource("deployment", "deployment", {
          ...record,
          status: "deleted",
          updatedAt: now(),
        }),
      ],
    };
  } finally {
    await deployment.close();
  }
}

/** Refuse to delete an app that has workers, or that does not answer. */
async function assertIdle(ctx: BehaviorContext): Promise<void> {
  const launches = new Launches(ctx);
  let active: string[];
  try {
    active = (await (await launches.client()).launches())
      .map(({ id, spec }) => spec?.name ?? id);
  } catch (error) {
    if (!(error instanceof PoolError)) throw error;
    throw new PoolError(
      `Cannot tell whether workers are running. Delete with force=true to do it anyway. ${error.message}`,
    );
  }
  if (active.length > 0) {
    throw new PoolError(
      `Workers are still running for: ${
        active.join(", ")
      }. Run stop with all=true first.`,
    );
  }
}

async function launch(
  args: LaunchArgs,
  ctx: BehaviorContext,
  host: Host = thisProcess,
): Promise<MethodResult> {
  if (args.idleTimeoutMs > args.lifetimeMs) {
    throw new PoolError("idleTimeoutMs is longer than lifetimeMs.");
  }
  return { dataHandles: [await new Launches(ctx, host).launch(args)] };
}

async function stop(
  { name, all, graceMs }: StopArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  if ((name === undefined) !== all) {
    throw new PoolError("Give either name or all=true.");
  }
  const launches = new Launches(ctx);
  return {
    dataHandles: name === undefined
      ? await launches.stopAll(graceMs)
      : await launches.stop(name, graceMs),
  };
}

async function status(
  _args: Record<string, never>,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const found = await readStatus(new Launches(ctx));
  ctx.logger.info("{active} of {max} workers are running", {
    active: found.activeWorkers,
    max: found.maxWorkers,
  });
  const record = { ...found, updatedAt: now() };
  return { dataHandles: [await ctx.writeResource("status", "status", record)] };
}

const LAUNCH_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LAUNCH_NAME_RULE = "Use up to 63 lowercase letters, digits, and dashes.";
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;

/** Runs Swamp workers in one pool app. */
export const behavior = {
  type: "@josh/cloudflare-swamp-worker/pool",
  version: "2026.12.17.1",
  globalArguments: z.object({
    appName: z.string().regex(
      /^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/,
      "Use up to 42 lowercase letters, digits, and dashes.",
    ).default("swamp-workers").describe("Name of the Worker in the account."),
    url: z.string().refine(
      isSafeUrl,
      "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
    ).optional().describe(
      "Address of the app. Defaults to the one deploy recorded.",
    ),
    token: z.string().regex(
      /^[\x21-\x7e]{32,}$/,
      "Use 32 or more printable characters without spaces.",
    ).meta({ sensitive: true }).describe(
      "Password of the app's control API, which deploy sets. Make one up and use a vault reference.",
    ),
    serveUrl: z.string().refine(
      isSafeServeUrl,
      "Use a wss URL without credentials, query, or fragment.",
    ).describe(
      "Address of this swamp serve for the workers, such as wss://swamp.example.com.",
    ),
    serveHeaders: z.record(
      z.string().regex(/^[A-Za-z0-9-]{1,100}$/),
      z.string().regex(/^[\x20-\x7e]{1,4096}$/),
    ).meta({ sensitive: true }).optional().describe(
      "Headers the workers send to serve, such as the CF-Access-Client-Id and CF-Access-Client-Secret of a Cloudflare Access service token.",
    ),
    // swamp-quality-ignore credentials-sensitive-field: names the vault that holds worker tokens, not a secret
    tokenVault: z.string().min(1).default("default").describe(
      "Vault that holds each worker's tokens while it runs.",
    ),
    accountId: z.string().regex(/^[0-9a-f]{32}$/).optional().describe(
      "Cloudflare account. Only deploy and delete need it. Defaults to CLOUDFLARE_ACCOUNT_ID or the Wrangler login's only account.",
    ),
    apiToken: z.string().regex(/^[\x21-\x7e]{20,}$/).optional()
      .meta({ sensitive: true }).describe(
        "Cloudflare API token that can edit Workers Scripts and Containers. Only deploy and delete need it. Without it, Wrangler's own login is used.",
      ),
    timeoutMs: z.number().int().min(1_000).max(600_000).default(30_000)
      .describe("Limit for each request."),
  }),
  resources: {
    deployment: {
      description: "The deployed app",
      schema: DeploymentSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    launch: {
      description: "Workers that were started together",
      schema: LaunchRecordSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
    status: {
      description: "What the app runs now",
      schema: StatusSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    deploy: {
      description:
        "Build the worker image and deploy it with the app. Needs Docker and Node here",
      kind: "update",
      arguments: z.object({
        maxWorkers: z.number().int().min(1).max(50).default(5).describe(
          "Most containers at a time, over all launches.",
        ),
        swampVersion: z.string().regex(/^[0-9A-Za-z.-]{1,64}$/).optional()
          .describe(
            "Version of the serve that workers connect to. Defaults to that of the swamp that runs this.",
          ),
      }),
      execute: deploy,
    },
    launch: {
      description: "Start workers and wait until they can take steps",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(LAUNCH_NAME, LAUNCH_NAME_RULE).describe(
          `Name of the launch, such as a workflow's run id. Its workers have the label ${LAUNCH_LABEL}=<name>. The same name never starts a second one while the first runs.`,
        ),
        workers: z.number().int().min(1).max(MAX_LAUNCH_WORKERS).default(1)
          .describe("Number of workers, each in its own container."),
        maxDispatches: z.number().int().min(1).max(1000).describe(
          "Steps a worker takes before it ends. Count every step that is placed on it.",
        ),
        labels: z.record(z.string().regex(LABEL), z.string().regex(LABEL))
          .refine(
            (labels) => !(LAUNCH_LABEL in labels),
            `The label "${LAUNCH_LABEL}" is set for you.`,
          ).default({}).describe("More labels for the workers."),
        instance: z.enum(INSTANCES).default("standard-1").describe(
          "Cloudflare's instance type.",
        ),
        idleTimeoutMs: z.number().int().min(10_000).max(MAX_LIFETIME_MS)
          .default(300_000).describe(
            "A worker without a step for this long ends.",
          ),
        lifetimeMs: z.number().int().min(60_000).max(MAX_LIFETIME_MS)
          .default(3_600_000).describe(
            "The container is destroyed after this long, whatever it does.",
          ),
        waitTimeoutMs: z.number().int().min(1_000).max(900_000)
          .default(180_000).describe("Limit for the workers to connect."),
      }),
      execute: launch,
    },
    stop: {
      description: "Stop workers and remove their tokens",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(LAUNCH_NAME, LAUNCH_NAME_RULE).optional()
          .describe("Launch to stop. One that is over is fine."),
        all: z.boolean().default(false).describe(
          "Stop everything the app runs, whoever launched it.",
        ),
        graceMs: z.number().int().min(0).max(20_000).default(5_000).describe(
          "Time for a worker to end by itself before its container is destroyed.",
        ),
      }),
      execute: stop,
    },
    status: {
      description: "Read what the app runs now, and what it may still cost",
      kind: "read",
      arguments: z.object({}),
      execute: status,
    },
    delete: {
      description:
        "Delete the app, its container application, and its images from Cloudflare",
      // Not "delete": swamp would mark the record deleted and refuse status
      // and deploy until a create. The method records the deletion itself.
      kind: "action",
      arguments: z.object({
        force: z.boolean().default(false).describe(
          "Delete it even if workers are running or the app does not answer.",
        ),
      }),
      execute: remove,
    },
  },
};

rejectUnknownArguments(behavior);
