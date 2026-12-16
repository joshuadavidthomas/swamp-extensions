// SPDX-License-Identifier: MIT
/** One named slot holding a Sprite checkpoint. @module */
import { z } from "npm:zod@4.4.3";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  ApiError,
  type EmptyArgs,
  emptyRequest,
  jsonRequest,
  runMethod,
  segment,
  withHandles,
} from "./_lib/core.ts";
import {
  Checkpoint,
  CheckpointEvents,
  checkpointStream,
  createCheckpoint,
} from "./_lib/checkpoints.ts";
import {
  bindSprite,
  boundSprite,
  type ChildContext,
  SpriteIdentity,
  spritePath,
} from "./_lib/sprite.ts";

const CheckpointRecord = Checkpoint.extend({ sprite: SpriteIdentity });

function methodDescription(name: string): string {
  const methods: Record<string, { description: string }> = model.methods;
  return methods[name].description;
}
function path(ctx: ChildContext, id: string, suffix = ""): string {
  return spritePath(
    ctx.globalArgs.sprite,
    `/checkpoints/${segment(id)}${suffix}`,
  );
}
async function savedId(ctx: ChildContext): Promise<string> {
  return CheckpointRecord.parse(await ctx.readResource("state")).id;
}
async function record(
  ctx: ChildContext,
  id: string,
  sprite: z.output<typeof SpriteIdentity>,
) {
  return {
    ...await jsonRequest(ctx, "GET", path(ctx, id), Checkpoint),
    sprite: { name: sprite.name, id: sprite.id },
  };
}

/** A checkpoint slot can be retaken; its previous id remains in resource history. */
export const model = {
  type: "@josh/sprites/checkpoint",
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
      300000,
    ),
    maxResponseBytes: z.number().int().min(1).max(1073741824).optional()
      .default(67108864),
    sprite: z.string().min(1).describe("Name of the Sprite this belongs to."),
    name: z.string().min(1).describe(
      "Local slot name for a saved checkpoint id.",
    ),
  }),
  resources: {
    state: {
      schema: CheckpointRecord,
      description: "Saved checkpoint and its Sprite identity",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    create: {
      schema: CheckpointEvents,
      description: "Checkpoint creation progress",
      lifetime: "7d",
      garbageCollection: 10,
    },
    restore: {
      schema: CheckpointEvents,
      description: "Checkpoint restoration progress",
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    create: {
      description:
        "Take a fresh checkpoint and point this slot at it; a bound slot is retaken and its old id stays in history",
      arguments: z.object({ comment: z.string().optional() }),
      execute: (args: { comment?: string }, ctx: ChildContext) =>
        runMethod(
          ctx,
          methodDescription("create"),
          "state",
          CheckpointRecord,
          async () => {
            const sprite = await bindSprite(ctx);
            const { events, checkpoint } = await createCheckpoint(
              ctx,
              ctx.globalArgs.sprite,
              args,
            );
            const progress = await ctx.writeResource(
              "create",
              "create",
              CheckpointEvents.parse(events),
            );
            return withHandles({
              ...checkpoint,
              sprite: { name: sprite.name, id: sprite.id },
            }, [progress]);
          },
        ),
    },
    get: {
      description: "Read the checkpoint id saved in this slot",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ChildContext) =>
        runMethod(
          ctx,
          methodDescription("get"),
          "state",
          CheckpointRecord,
          async () => {
            const sprite = await boundSprite(ctx);
            return record(ctx, await savedId(ctx), sprite);
          },
        ),
    },
    restore: {
      description: "Restore the checkpoint id saved in this slot",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ChildContext) =>
        runMethod(
          ctx,
          methodDescription("restore"),
          "restore",
          CheckpointEvents,
          async () => {
            await boundSprite(ctx);
            return checkpointStream(
              ctx,
              path(ctx, await savedId(ctx), "/restore"),
            );
          },
        ),
    },
    delete: {
      description:
        "Delete the checkpoint id saved in this slot; an already absent checkpoint succeeds",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ChildContext) =>
        runMethod(ctx, methodDescription("delete"), null, async () => {
          await boundSprite(ctx);
          try {
            await emptyRequest(ctx, "DELETE", path(ctx, await savedId(ctx)));
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) {
              throw error;
            }
          }
          await ctx.deleteResource("state");
        }),
    },
    lookup: {
      description: "Adopt an existing checkpoint id into this slot",
      arguments: z.object({ checkpoint_id: z.string().min(1) }),
      execute: (args: { checkpoint_id: string }, ctx: ChildContext) =>
        runMethod(
          ctx,
          methodDescription("lookup"),
          "state",
          CheckpointRecord,
          async () => record(ctx, args.checkpoint_id, await bindSprite(ctx)),
        ),
    },
  },
};
rejectUnknownArguments(model);
