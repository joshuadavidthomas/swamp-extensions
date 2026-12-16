// SPDX-License-Identifier: MIT

/**
 * The Fly organization the token belongs to.
 * The model keeps API credentials out of stored data and preserves API Sprite
 * fields for other models to read with CEL expressions.
 *
 * @module
 */

import { z } from "npm:zod@4.4.3";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  ApiError,
  type Context,
  emptyRequest,
  Input,
  inputBytes,
  jsonRequest,
  runMethod,
  segment,
  withHandles,
} from "./_lib/core.ts";
import { Checkpoint, createCheckpoint } from "./_lib/checkpoints.ts";
import { envPairs, executeHttp } from "./_lib/exec.ts";
import { type ManagementExec } from "./_lib/local-api.ts";
import {
  Service,
  ServiceSpec,
  serviceStream,
  unappliedChange,
} from "./_lib/services.ts";
import { ConnectionsResponseSchema } from "./_lib/connectors.ts";
import {
  NetworkPolicy,
  NetworkPolicyInput,
  PrivilegesPolicy,
  PrivilegesPolicyInput,
  ResourcesPolicy,
  ResourcesPolicyInput,
} from "./_lib/policy.ts";
import { spritePath, SpriteResponse } from "./_lib/sprite.ts";
import { SpriteStreamOutput, watchSpriteStates } from "./_lib/sprite-stream.ts";
import { Usage, UsageSprites } from "./_lib/usage.ts";
import {
  fanOut,
  listAllSprites,
  recordSchema,
  SpriteSelector,
  summarySchema,
} from "./_lib/fanout.ts";

const InventorySchema = z.object({
  organization: z.object({
    name: z.string().nullable(),
    runningLimit: z.number().int().nonnegative().nullable(),
    warmLimit: z.number().int().nonnegative().nullable(),
  }),
  counts: z.object({
    total: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    warm: z.number().int().nonnegative(),
    cold: z.number().int().nonnegative(),
    suspended: z.number().int().nonnegative(),
    deleting: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
  }),
  sprites: z.array(SpriteResponse),
  prefix: z.string().nullable(),
  observedAt: z.iso.datetime({ offset: true }),
});
type OrganizationContext = Context & { managementExec?: ManagementExec };
function methodDescription(name: string): string {
  const methods: Record<string, { description: string }> = model.methods;
  return methods[name].description;
}
type OrganizationExecInput = {
  cmd: string[];
  path?: string;
  dir?: string;
  env?: Record<string, string>;
  input?:
    | { kind: "text"; text: string }
    | { kind: "base64"; base64: string };
  select: z.output<typeof SpriteSelector>;
};

const network = z.object({ policy: NetworkPolicy.nullable().optional() });
const privileges = z.object({ policy: PrivilegesPolicy.nullable().optional() });
const resources = z.object({ policy: ResourcesPolicy.nullable().optional() });
const upgradeExtra = z.object({ version: z.string().nullable().optional() });
const emptyExtra = z.object({});
const checkpointExtra = z.object({
  checkpoint: Checkpoint.nullable().optional(),
});
const serviceExtra = z.object({
  serviceName: z.string(),
  exitCode: z.number().int().nullable().optional(),
  service: Service.nullable().optional(),
});
const serviceExitExtra = z.object({
  serviceName: z.string(),
  exitCode: z.number().int().nullable().optional(),
});
const serviceDeleteExtra = z.object({ serviceName: z.string() });
const execExtra = z.object({
  exitCode: z.number().int().nullable(),
  stdoutBytes: z.number().int().nonnegative().nullable(),
  stderrBytes: z.number().int().nonnegative().nullable(),
}).partial();
const ExecSummary = summarySchema(execExtra).extend({
  nonzero: z.number().int().nonnegative(),
});

const SelectArgs = z.object({
  select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
});
const ServiceDurationArgs = z.object({
  select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
  service_name: z.string().min(1),
  duration: z.string().min(1).optional(),
});
const WatchSpritesArgs = z.object({
  prefix: z.string().min(1).optional().describe(
    "Only watch Sprite names with this prefix.",
  ),
  maxSprites: z.number().int().min(1).max(500).optional().default(500).describe(
    "Watch at most this many Sprites, newest first.",
  ),
  durationMs: z.number().int().positive().max(2_147_483_647),
  maxEvents: z.number().int().positive().max(100_000).optional().default(1_000)
    .describe(
      "Stop after this many Sprite states, including the first one for each Sprite.",
    ),
});
const SpriteUsage = Usage.extend({ sprite: z.string() });
const UsageArgs = z.object({
  start: z.iso.datetime({ offset: true }).describe("Inclusive start time."),
  end: z.iso.datetime({ offset: true }).optional().describe(
    "Exclusive end time; the API default is now.",
  ),
  interval: z.string().min(1).optional().describe(
    "Bucket duration such as 1h, or auto. Omit for a single total.",
  ),
  group_by: z.string().min(1).optional().describe(
    "Set to sprite for a per-Sprite breakdown. Omit for organization totals.",
  ),
});
const UsageSpritesArgs = z.object({
  start: z.iso.datetime({ offset: true }).describe("Start time."),
  end: z.iso.datetime({ offset: true }).optional().describe(
    "End time; the API default is now.",
  ),
});
const SpriteUsageArgs = z.object({
  sprite: z.string().min(1).describe(
    "Sprite to report on, such as a sprite_ref from listUsageSprites. Deleted Sprites are allowed.",
  ),
  start: z.iso.datetime({ offset: true }).describe("Inclusive start time."),
  end: z.iso.datetime({ offset: true }).optional().describe(
    "Exclusive end time; the API default is now.",
  ),
  interval: z.string().min(1).optional().describe(
    "Bucket duration such as 1h, or auto. Omit for a single total.",
  ),
});

function runOrganizationServiceAction(
  args: z.output<typeof ServiceDurationArgs>,
  context: Context,
  method: "startService" | "restartService",
  spec: "spriteStartService" | "spriteRestartService",
  action: "start" | "restart",
) {
  return runMethod(
    context,
    methodDescription(method),
    method,
    summarySchema(serviceExitExtra),
    () =>
      fanOut(
        context,
        args.select,
        spec,
        method,
        serviceExitExtra,
        async (sprite) => {
          const path = spritePath(
            sprite.name,
            `/services/${segment(args.service_name)}`,
          );
          const { events } = await serviceStream(
            context,
            "POST",
            `${path}/${action}`,
            { query: { duration: args.duration } },
            "progress",
          );
          const exited = events.find((event) => event.type === "exit");
          if (exited) {
            return {
              failed: `exited during startup with code ${
                exited.exit_code ?? "unknown"
              }`,
              exitCode: exited.exit_code ?? null,
            };
          }
          await jsonRequest(context, "GET", path, Service);
          return { exitCode: null };
        },
        { serviceName: args.service_name },
      ),
  );
}

/** Run organization exec through an injectable HTTP exec transport. */
async function executeOrganizationExec(
  args: OrganizationExecInput,
  context: OrganizationContext,
  execute: ManagementExec,
) {
  const summary = await fanOut(
    context,
    args.select,
    "spriteExec",
    "exec",
    execExtra,
    async (sprite) => {
      const result = await execute(context, sprite.name, {
        cmd: args.cmd,
        path: args.path,
        dir: args.dir,
        env: envPairs(args.env),
        stdin: args.input !== undefined,
      }, inputBytes(args.input));
      context.signal.throwIfAborted();
      const stdout = await context.createFileWriter(
        "spriteExecStdout",
        `execStdout-${sprite.id}`,
      ).writeAll(result.stdout);
      const stderr = await context.createFileWriter(
        "spriteExecStderr",
        `execStderr-${sprite.id}`,
      ).writeAll(result.stderr);
      return {
        handles: [stdout, stderr],
        exitCode: result.exitCode,
        stdoutBytes: result.stdout.length,
        stderrBytes: result.stderr.length,
      };
    },
  );
  const nonzero =
    summary.data.results.filter((row) =>
      row.status === "applied" && row.exitCode !== 0
    ).length;
  return withHandles({ ...summary.data, nonzero }, summary.handles);
}

/** The Fly organization the token belongs to: its Sprites and its connections. */
export const model = {
  type: "@josh/sprites/organization",
  version: "2026.12.15.1",
  upgrades: [
    {
      toVersion: "2026.12.15.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
  globalArguments: z.object({
    token: z.string().meta({ sensitive: true }).min(1).regex(
      /^[\x21-\x7e]+$/,
      "Use a bearer token without spaces or control characters.",
    ).describe("Organization token; use a vault reference."),
    baseUrl: z.url({ protocol: /^https$/, error: "Use an HTTPS API endpoint." })
      .optional().default("https://api.sprites.dev"),
    timeoutMs: z.number().int().min(1).max(2147483647).optional().default(
      30000,
    ),
    maxResponseBytes: z.number().int().min(1).max(1073741824).optional()
      .default(67108864),
  }),
  files: {
    spriteExecStdout: {
      description: "Operation bytes; may contain application secrets",
      contentType: "application/octet-stream",
      lifetime: "7d",
      garbageCollection: 10,
    },
    spriteExecStderr: {
      description: "Operation bytes; may contain application secrets",
      contentType: "application/octet-stream",
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  resources: {
    listConnectors: {
      schema: ConnectionsResponseSchema,
      description: "Complete organization connector collection",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    setNetworkPolicy: {
      schema: summarySchema(network),
      description:
        "Last setNetworkPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteSetNetworkPolicy: {
      schema: recordSchema(network),
      description:
        "One Sprite's outcome of setNetworkPolicy; instance name setNetworkPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    setPrivilegesPolicy: {
      schema: summarySchema(privileges),
      description:
        "Last setPrivilegesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteSetPrivilegesPolicy: {
      schema: recordSchema(privileges),
      description:
        "One Sprite's outcome of setPrivilegesPolicy; instance name setPrivilegesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    setResourcesPolicy: {
      schema: summarySchema(resources),
      description:
        "Last setResourcesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteSetResourcesPolicy: {
      schema: recordSchema(resources),
      description:
        "One Sprite's outcome of setResourcesPolicy; instance name setResourcesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletePrivilegesPolicy: {
      schema: summarySchema(emptyExtra),
      description:
        "Last deletePrivilegesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteDeletePrivilegesPolicy: {
      schema: recordSchema(emptyExtra),
      description:
        "One Sprite's outcome of deletePrivilegesPolicy; instance name deletePrivilegesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deleteResourcesPolicy: {
      schema: summarySchema(emptyExtra),
      description:
        "Last deleteResourcesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteDeleteResourcesPolicy: {
      schema: recordSchema(emptyExtra),
      description:
        "One Sprite's outcome of deleteResourcesPolicy; instance name deleteResourcesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    getNetworkPolicy: {
      schema: summarySchema(network),
      description:
        "Last getNetworkPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteGetNetworkPolicy: {
      schema: recordSchema(network),
      description:
        "One Sprite's outcome of getNetworkPolicy; instance name getNetworkPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    getPrivilegesPolicy: {
      schema: summarySchema(privileges),
      description:
        "Last getPrivilegesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteGetPrivilegesPolicy: {
      schema: recordSchema(privileges),
      description:
        "One Sprite's outcome of getPrivilegesPolicy; instance name getPrivilegesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    getResourcesPolicy: {
      schema: summarySchema(resources),
      description:
        "Last getResourcesPolicy run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteGetResourcesPolicy: {
      schema: recordSchema(resources),
      description:
        "One Sprite's outcome of getResourcesPolicy; instance name getResourcesPolicy-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    upgrade: {
      schema: summarySchema(upgradeExtra),
      description:
        "Last upgrade run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteUpgrade: {
      schema: recordSchema(upgradeExtra),
      description:
        "One Sprite's outcome of upgrade; instance name upgrade-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    restart: {
      schema: summarySchema(emptyExtra),
      description:
        "Last restart run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteRestart: {
      schema: recordSchema(emptyExtra),
      description:
        "One Sprite's outcome of restart; instance name restart-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    createCheckpoint: {
      schema: summarySchema(checkpointExtra),
      description:
        "Last createCheckpoint run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteCreateCheckpoint: {
      schema: recordSchema(checkpointExtra),
      description:
        "One Sprite's outcome of createCheckpoint; instance name createCheckpoint-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    putService: {
      schema: summarySchema(serviceExtra),
      description:
        "Last putService run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spritePutService: {
      schema: recordSchema(serviceExtra),
      description:
        "One Sprite's outcome of putService; instance name putService-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    startService: {
      schema: summarySchema(serviceExitExtra),
      description:
        "Last startService run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteStartService: {
      schema: recordSchema(serviceExitExtra),
      description:
        "One Sprite's outcome of startService; instance name startService-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    stopService: {
      schema: summarySchema(serviceExitExtra),
      description:
        "Last stopService run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteStopService: {
      schema: recordSchema(serviceExitExtra),
      description:
        "One Sprite's outcome of stopService; instance name stopService-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    restartService: {
      schema: summarySchema(serviceExitExtra),
      description:
        "Last restartService run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteRestartService: {
      schema: recordSchema(serviceExitExtra),
      description:
        "One Sprite's outcome of restartService; instance name restartService-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deleteService: {
      schema: summarySchema(serviceDeleteExtra),
      description:
        "Last deleteService run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteDeleteService: {
      schema: recordSchema(serviceDeleteExtra),
      description:
        "One Sprite's outcome of deleteService; instance name deleteService-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    exec: {
      schema: ExecSummary,
      description:
        "Last exec run: which Sprites it matched, applied to, and failed on",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    spriteExec: {
      schema: recordSchema(execExtra),
      description:
        "One Sprite's outcome of exec; instance name exec-<sprite-id>",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listSprites: {
      schema: InventorySchema,
      description: "Current Sprites and capacity limits for one organization",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    watchSprites: {
      schema: SpriteStreamOutput,
      description:
        "Bounded Sprite status observation; never an exhaustive history",
      lifetime: "7d",
      garbageCollection: 10,
    },
    getUsage: {
      schema: Usage,
      description: "Recorded organization usage for one period",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    listUsageSprites: {
      schema: UsageSprites,
      description: "Sprites with recorded usage in one period",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    getSpriteUsage: {
      schema: SpriteUsage,
      description: "Recorded usage of one Sprite for one period",
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    exec: {
      description:
        "Run one command on every Sprite the selector matches over HTTP exec; a nonzero exit is recorded, not failed; stdout and stderr are saved per Sprite as execStdout-<sprite-id> and execStderr-<sprite-id>",
      arguments: z.object({
        cmd: z.array(z.string()).min(1).describe(
          "Program and argv, encoded as repeated cmd parameters.",
        ),
        path: z.string().optional(),
        dir: z.string().optional(),
        env: z.record(z.string(), z.string()).optional().meta({
          sensitive: true,
        }),
        input: z.discriminatedUnion("kind", Input.options).optional().meta({
          sensitive: true,
        }),
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
      }),
      execute: (
        args: OrganizationExecInput,
        context: OrganizationContext,
      ) =>
        runMethod(
          context,
          methodDescription("exec"),
          "exec",
          ExecSummary,
          () =>
            executeOrganizationExec(
              args,
              context,
              context.managementExec ?? executeHttp,
            ),
        ),
    },
    listSprites: {
      description: "Read every Sprite visible to the organization token",
      arguments: z.object({
        prefix: z.string().min(1).optional().describe(
          "Only include Sprite names with this prefix.",
        ),
      }),
      execute: (args: { prefix?: string }, context: Context) =>
        runMethod(
          context,
          methodDescription("listSprites"),
          "listSprites",
          InventorySchema,
          async () => {
            const budget = { remaining: context.globalArgs.maxResponseBytes };
            const { organization, sprites } = await listAllSprites(
              context,
              args,
              budget,
            );
            const statusCounts = {
              running: 0,
              warm: 0,
              cold: 0,
              suspended: 0,
              deleting: 0,
              error: 0,
            };
            for (const sprite of sprites) statusCounts[sprite.status] += 1;
            const inventory = {
              organization,
              counts: { total: sprites.length, ...statusCounts },
              sprites,
              prefix: args.prefix ?? null,
              observedAt: new Date().toISOString(),
            };
            context.logger.info(
              "Read {count} Sprites for organization {name}",
              {
                count: inventory.counts.total,
                name: inventory.organization.name,
              },
            );
            return inventory;
          },
        ),
    },
    watchSprites: {
      description:
        "Observe Sprite status and version changes across the organization for a bounded duration",
      arguments: WatchSpritesArgs,
      execute: (args: z.output<typeof WatchSpritesArgs>, context: Context) =>
        runMethod(
          context,
          methodDescription("watchSprites"),
          "watchSprites",
          SpriteStreamOutput,
          () => watchSpriteStates(context, args),
        ),
    },
    setNetworkPolicy: {
      description:
        "Replace the network policy on every Sprite the selector matches; a failed Sprite is recorded and the rest continue; each Sprite's outcome is also saved as setNetworkPolicy-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        policy: z.strictObject(NetworkPolicyInput.shape),
      }),
      execute: (
        args: {
          select: z.output<typeof SpriteSelector>;
          policy: z.output<typeof NetworkPolicyInput>;
        },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("setNetworkPolicy"),
          "setNetworkPolicy",
          summarySchema(network),
          () =>
            fanOut(
              context,
              args.select,
              "spriteSetNetworkPolicy",
              "setNetworkPolicy",
              network,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "POST",
                  spritePath(sprite.name, "/policy/network"),
                  { json: args.policy },
                );
                return { policy: args.policy };
              },
            ),
        ),
    },
    setPrivilegesPolicy: {
      description:
        "Set the privileges policy on every Sprite the selector matches; a failed Sprite is recorded and the rest continue; each Sprite's outcome is also saved as setPrivilegesPolicy-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        policy: z.strictObject(PrivilegesPolicyInput.shape),
      }),
      execute: (
        args: {
          select: z.output<typeof SpriteSelector>;
          policy: z.output<typeof PrivilegesPolicyInput>;
        },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("setPrivilegesPolicy"),
          "setPrivilegesPolicy",
          summarySchema(privileges),
          () =>
            fanOut(
              context,
              args.select,
              "spriteSetPrivilegesPolicy",
              "setPrivilegesPolicy",
              privileges,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "POST",
                  spritePath(sprite.name, "/policy/privileges"),
                  { json: args.policy },
                );
                return { policy: args.policy };
              },
            ),
        ),
    },
    setResourcesPolicy: {
      description:
        "Set the resources policy on every Sprite the selector matches; a failed Sprite is recorded and the rest continue; each Sprite's outcome is also saved as setResourcesPolicy-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        policy: z.strictObject(ResourcesPolicyInput.shape),
      }),
      execute: (
        args: {
          select: z.output<typeof SpriteSelector>;
          policy: z.output<typeof ResourcesPolicyInput>;
        },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("setResourcesPolicy"),
          "setResourcesPolicy",
          summarySchema(resources),
          () =>
            fanOut(
              context,
              args.select,
              "spriteSetResourcesPolicy",
              "setResourcesPolicy",
              resources,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "POST",
                  spritePath(sprite.name, "/policy/resources"),
                  { json: args.policy },
                );
                return { policy: args.policy };
              },
            ),
        ),
    },
    deletePrivilegesPolicy: {
      description:
        "Remove the privileges policy from every Sprite the selector matches; a failed Sprite is recorded and the rest continue; each Sprite's outcome is also saved as deletePrivilegesPolicy-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("deletePrivilegesPolicy"),
          "deletePrivilegesPolicy",
          summarySchema(emptyExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteDeletePrivilegesPolicy",
              "deletePrivilegesPolicy",
              emptyExtra,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "DELETE",
                  spritePath(sprite.name, "/policy/privileges"),
                );
                return {};
              },
            ),
        ),
    },
    deleteResourcesPolicy: {
      description:
        "Remove the resources policy from every Sprite the selector matches; a failed Sprite is recorded and the rest continue; each Sprite's outcome is also saved as deleteResourcesPolicy-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("deleteResourcesPolicy"),
          "deleteResourcesPolicy",
          summarySchema(emptyExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteDeleteResourcesPolicy",
              "deleteResourcesPolicy",
              emptyExtra,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "DELETE",
                  spritePath(sprite.name, "/policy/resources"),
                );
                return {};
              },
            ),
        ),
    },
    getNetworkPolicy: {
      description:
        "Read the network policy from every Sprite the selector matches; each Sprite's outcome is also saved as getNetworkPolicy-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("getNetworkPolicy"),
          "getNetworkPolicy",
          summarySchema(network),
          () =>
            fanOut(
              context,
              args.select,
              "spriteGetNetworkPolicy",
              "getNetworkPolicy",
              network,
              async (sprite) => ({
                policy: await jsonRequest(
                  context,
                  "GET",
                  spritePath(sprite.name, "/policy/network"),
                  NetworkPolicy,
                ),
              }),
            ),
        ),
    },
    getPrivilegesPolicy: {
      description:
        "Read the privileges policy from every Sprite the selector matches; each Sprite's outcome is also saved as getPrivilegesPolicy-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("getPrivilegesPolicy"),
          "getPrivilegesPolicy",
          summarySchema(privileges),
          () =>
            fanOut(
              context,
              args.select,
              "spriteGetPrivilegesPolicy",
              "getPrivilegesPolicy",
              privileges,
              async (sprite) => ({
                policy: await jsonRequest(
                  context,
                  "GET",
                  spritePath(sprite.name, "/policy/privileges"),
                  PrivilegesPolicy,
                ),
              }),
            ),
        ),
    },
    getResourcesPolicy: {
      description:
        "Read the resources policy from every Sprite the selector matches; each Sprite's outcome is also saved as getResourcesPolicy-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("getResourcesPolicy"),
          "getResourcesPolicy",
          summarySchema(resources),
          () =>
            fanOut(
              context,
              args.select,
              "spriteGetResourcesPolicy",
              "getResourcesPolicy",
              resources,
              async (sprite) => ({
                policy: await jsonRequest(
                  context,
                  "GET",
                  spritePath(sprite.name, "/policy/resources"),
                  ResourcesPolicy,
                ),
              }),
            ),
        ),
    },
    upgrade: {
      description:
        "Request a runtime upgrade on every Sprite the selector matches; success only records provider acceptance; each Sprite's outcome is also saved as upgrade-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        version: z.string().min(1).optional(),
      }),
      execute: (
        args: { select: z.output<typeof SpriteSelector>; version?: string },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("upgrade"),
          "upgrade",
          summarySchema(upgradeExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteUpgrade",
              "upgrade",
              upgradeExtra,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "POST",
                  spritePath(sprite.name, "/upgrade"),
                  args.version ? { json: { version: args.version } } : {},
                );
                return { version: args.version ?? null };
              },
            ),
        ),
    },
    restart: {
      description:
        "Request a restart on every Sprite the selector matches; success only records provider acceptance; each Sprite's outcome is also saved as restart-<sprite-id>",
      arguments: SelectArgs,
      execute: (
        args: { select: z.output<typeof SpriteSelector> },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("restart"),
          "restart",
          summarySchema(emptyExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteRestart",
              "restart",
              emptyExtra,
              async (sprite) => {
                await emptyRequest(
                  context,
                  "POST",
                  spritePath(sprite.name, "/restart"),
                );
                return {};
              },
            ),
        ),
    },
    createCheckpoint: {
      description:
        "Take a checkpoint on every Sprite the selector matches; each Sprite's outcome is also saved as createCheckpoint-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        comment: z.string().optional(),
      }),
      execute: (
        args: { select: z.output<typeof SpriteSelector>; comment?: string },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("createCheckpoint"),
          "createCheckpoint",
          summarySchema(checkpointExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteCreateCheckpoint",
              "createCheckpoint",
              checkpointExtra,
              async (sprite) => {
                const { checkpoint } = await createCheckpoint(
                  context,
                  sprite.name,
                  { comment: args.comment },
                );
                return { checkpoint };
              },
            ),
        ),
    },
    putService: {
      description:
        "Create or update the named service on every Sprite the selector matches; each Sprite's outcome is also saved as putService-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        service_name: z.string().min(1),
        service: z.strictObject(ServiceSpec.shape),
        duration: z.string().min(1).optional(),
      }),
      execute: (
        args: {
          select: z.output<typeof SpriteSelector>;
          service_name: string;
          service: z.output<typeof ServiceSpec>;
          duration?: string;
        },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("putService"),
          "putService",
          summarySchema(serviceExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spritePutService",
              "putService",
              serviceExtra,
              async (sprite) => {
                const path = spritePath(
                  sprite.name,
                  `/services/${segment(args.service_name)}`,
                );
                const { events, message } = await serviceStream(
                  context,
                  "PUT",
                  path,
                  {
                    query: { duration: args.duration },
                    json: args.service,
                  },
                  "progress",
                );
                const exited = events.find((event) => event.type === "exit");
                if (exited) {
                  return {
                    failed: `exited during startup with code ${
                      exited.exit_code ?? "unknown"
                    }`,
                    exitCode: exited.exit_code ?? null,
                    service: null,
                  };
                }
                const service = await jsonRequest(
                  context,
                  "GET",
                  path,
                  Service,
                );
                return {
                  failed: message === undefined
                    ? undefined
                    : unappliedChange(args.service, service),
                  exitCode: null,
                  service,
                };
              },
              { serviceName: args.service_name },
            ),
        ),
    },
    startService: {
      description:
        "Start the named service on every Sprite the selector matches; each Sprite's outcome is also saved as startService-<sprite-id>",
      arguments: ServiceDurationArgs,
      execute: (
        args: z.output<typeof ServiceDurationArgs>,
        context: Context,
      ) =>
        runOrganizationServiceAction(
          args,
          context,
          "startService",
          "spriteStartService",
          "start",
        ),
    },
    stopService: {
      description:
        "Stop the named service on every Sprite the selector matches; each Sprite's outcome is also saved as stopService-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        service_name: z.string().min(1),
        timeout: z.string().min(1).optional(),
      }),
      execute: (
        args: {
          select: z.output<typeof SpriteSelector>;
          service_name: string;
          timeout?: string;
        },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("stopService"),
          "stopService",
          summarySchema(serviceExitExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteStopService",
              "stopService",
              serviceExitExtra,
              async (sprite) => {
                const path = spritePath(
                  sprite.name,
                  `/services/${segment(args.service_name)}`,
                );
                const { events } = await serviceStream(
                  context,
                  "POST",
                  `${path}/stop`,
                  { query: { timeout: args.timeout } },
                  "progress",
                );
                const stopped = events.find((event) =>
                  event.type === "stopped" || event.type === "exit"
                );
                return { exitCode: stopped?.exit_code ?? null };
              },
              { serviceName: args.service_name },
            ),
        ),
    },
    restartService: {
      description:
        "Restart the named service on every Sprite the selector matches; each Sprite's outcome is also saved as restartService-<sprite-id>",
      arguments: ServiceDurationArgs,
      execute: (
        args: z.output<typeof ServiceDurationArgs>,
        context: Context,
      ) =>
        runOrganizationServiceAction(
          args,
          context,
          "restartService",
          "spriteRestartService",
          "restart",
        ),
    },
    deleteService: {
      description:
        "Delete the named service on every Sprite the selector matches; each Sprite's outcome is also saved as deleteService-<sprite-id>",
      arguments: z.object({
        select: z.strictObject(SpriteSelector.shape).pipe(SpriteSelector),
        service_name: z.string().min(1),
      }),
      execute: (
        args: { select: z.output<typeof SpriteSelector>; service_name: string },
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("deleteService"),
          "deleteService",
          summarySchema(serviceDeleteExtra),
          () =>
            fanOut(
              context,
              args.select,
              "spriteDeleteService",
              "deleteService",
              serviceDeleteExtra,
              async (sprite) => {
                const path = spritePath(
                  sprite.name,
                  `/services/${segment(args.service_name)}`,
                );
                try {
                  await emptyRequest(context, "DELETE", path);
                } catch (error) {
                  if (context.signal.aborted) throw error;
                  if (
                    !(error instanceof ApiError && error.status === 404)
                  ) throw error;
                }
                return {};
              },
              { serviceName: args.service_name },
            ),
        ),
    },
    listConnectors: {
      description: "List organization connectors",
      arguments: z.object({ provider: z.string().optional() }),
      execute: (args: { provider?: string }, context: Context) =>
        runMethod(
          context,
          methodDescription("listConnectors"),
          "listConnectors",
          ConnectionsResponseSchema,
          () =>
            jsonRequest(
              context,
              "GET",
              "/v1/oauth/connections",
              ConnectionsResponseSchema,
              { query: { provider: args.provider } },
            ),
        ),
    },
    getUsage: {
      description:
        "Read recorded organization usage for a period, in total or per Sprite",
      arguments: UsageArgs,
      execute: (args: z.output<typeof UsageArgs>, context: Context) =>
        runMethod(
          context,
          methodDescription("getUsage"),
          "getUsage",
          Usage,
          () =>
            jsonRequest(context, "GET", "/v1/usage", Usage, { query: args }),
        ),
    },
    listUsageSprites: {
      description:
        "List Sprites with recorded usage in a period, including deleted Sprites",
      arguments: UsageSpritesArgs,
      execute: (args: z.output<typeof UsageSpritesArgs>, context: Context) =>
        runMethod(
          context,
          methodDescription("listUsageSprites"),
          "listUsageSprites",
          UsageSprites,
          () =>
            jsonRequest(
              context,
              "GET",
              "/v1/usage/filters/sprites",
              UsageSprites,
              { query: args },
            ),
        ),
    },
    getSpriteUsage: {
      description:
        "Read recorded usage of one Sprite for a period, including a deleted Sprite",
      arguments: SpriteUsageArgs,
      execute: (
        { sprite, ...query }: z.output<typeof SpriteUsageArgs>,
        context: Context,
      ) =>
        runMethod(
          context,
          methodDescription("getSpriteUsage"),
          "getSpriteUsage",
          SpriteUsage,
          async () => ({
            ...await jsonRequest(
              context,
              "GET",
              `/v1/usage/${segment(sprite)}`,
              Usage,
              { query },
            ),
            sprite,
          }),
        ),
    },
  },
};
rejectUnknownArguments(model);
