// SPDX-License-Identifier: MIT
/**
 * Publishes widgets to the phone Home Screen through the T3 Code mobile app.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  type DataHandle,
  type MethodResult,
  now,
  withClient,
} from "./_lib/behavior.ts";
import { slugify } from "./_lib/prompts.ts";
import { JsonObject } from "./_lib/schemas.ts";

// Elements stay open: newer servers may return kinds this version predates.
const Widget = z.object({
  id: z.string(),
  title: z.string(),
  elements: z.array(JsonObject),
  threadId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const SetResult = z.object({ widget: Widget, placement: z.string() });
const ListResult = z.object({ widgets: z.array(Widget) });
const DeleteResult = z.object({ id: z.string() });

const Tone = z.enum([
  "primary",
  "secondary",
  "accent",
  "success",
  "warning",
  "danger",
]);
const Label = z.string().trim().min(1).max(200);
const TextElement = z.strictObject({
  type: z.literal("text"),
  text: Label,
  style: z.enum(["title", "body", "caption", "metric"]).optional(),
  tone: Tone.optional(),
});
const GaugeElement = z.strictObject({
  type: z.literal("gauge"),
  label: Label,
  value: z.number().min(0).max(1),
  valueText: Label.optional(),
  tone: Tone.optional(),
});
const ButtonElement = z.strictObject({
  type: z.literal("button"),
  label: z.string().trim().min(1).max(40),
  action: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("url"),
      url: z.string().regex(/^https:\/\/\S+$/).max(2_000),
    }),
    z.strictObject({ type: z.literal("prompt"), text: Label }),
    z.strictObject({
      type: z.literal("runTask"),
      scheduledTaskId: z.string().min(1),
    }),
  ]),
  tone: Tone.optional(),
});
/** An element the phone app can draw. */
const WidgetElement = z.discriminatedUnion("type", [
  TextElement,
  GaugeElement,
  z.strictObject({
    type: z.literal("list"),
    items: z.array(z.strictObject({
      text: Label,
      detail: Label.optional(),
      done: z.boolean().optional(),
    })).max(8),
    toggleable: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("row"),
    items: z.array(
      z.discriminatedUnion("type", [TextElement, GaugeElement, ButtonElement]),
    ).min(1).max(4),
  }),
  ButtonElement,
  z.strictObject({
    type: z.literal("counter"),
    label: Label,
    value: z.number().int(),
    step: z.number().int().positive().optional(),
    tone: Tone.optional(),
  }),
]);

const recordName = (id: string): string => `widget-${slugify(id, 128)}`;

/** Call a widget tool and store the record built from its result. */
function perform<S extends z.ZodType>(
  tool: string,
  schema: S,
  store: (ctx: BehaviorContext, result: z.output<S>) => Promise<DataHandle>,
) {
  return <A extends object>(
    args: A,
    ctx: BehaviorContext,
  ): Promise<MethodResult> =>
    withClient(
      ctx,
      tool,
      async (client) => await store(ctx, await client.call(tool, args, schema)),
    );
}

async function storeDeletion(
  ctx: BehaviorContext,
  { id }: z.output<typeof DeleteResult>,
): Promise<DataHandle> {
  await ctx.deleteResource?.(recordName(id));
  return await ctx.writeResource("deletion", `deletion-${slugify(id, 128)}`, {
    id,
    deletedAt: now(),
  });
}

/** Creates, lists, and deletes phone Home Screen widgets. */
export const behavior = {
  type: "@josh/t3code/widget",
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
  globalArguments: z.object({
    transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
      "auto uses MCP when url is set and the local t3 command otherwise.",
    ),
    url: z.url({ protocol: /^https?$/ }).optional().describe(
      "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .optional().describe("MCP bearer token; use a vault reference."),
    environmentId: z.string().min(1).optional().describe(
      "Linked environment to act in. MCP only.",
    ),
    modeLimit: z.string().regex(
      /^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/,
    ).optional().describe(
      "Narrow this client's permissions, such as auto/default. MCP only.",
    ),
    t3Bin: z.string().min(1).optional().describe("Path to the t3 command."),
    baseDir: z.string().min(1).optional().describe(
      "T3 Code data directory for the local t3 command.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request or command, not for a whole wait."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216).describe("Largest response to accept, in bytes."),
  }),
  resources: {
    widget: {
      description: "One widget as T3 Code stored it",
      schema: Widget.extend({ placement: SetResult.shape.placement }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    widgets: {
      description: "All widgets in this environment",
      schema: ListResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    deletion: {
      description: "A deleted widget",
      schema: DeleteResult.extend({ deletedAt: z.iso.datetime() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    set: {
      description:
        "Create a phone Home Screen widget, or replace the one named by id. Run list first: replacing it undoes what people ticked or counted on the phone. MCP only",
      kind: "update",
      arguments: z.object({
        id: z.string().min(1).optional().describe(
          "Widget to replace, from list. Omit to create one.",
        ),
        title: z.string().trim().min(1).max(60).describe(
          "Title shown on the widget.",
        ),
        elements: z.array(WidgetElement).min(1).max(12).describe(
          "What the widget shows, from top to bottom: text, gauge, list, row, button, or counter.",
        ),
      }),
      execute: perform(
        "t3_widget_set",
        SetResult,
        (ctx, { widget, placement }) =>
          ctx.writeResource("widget", recordName(widget.id), {
            ...widget,
            placement,
          }),
      ),
    },
    list: {
      description:
        "Record every widget with its current content, including changes made on the phone. MCP only",
      kind: "list",
      arguments: z.object({}),
      execute: perform(
        "t3_widget_list",
        ListResult,
        (ctx, { widgets }) =>
          ctx.writeResource("widgets", "widgets", {
            widgets,
            updatedAt: now(),
          }),
      ),
    },
    delete: {
      description: "Remove a widget from T3 Code. MCP only",
      // Not "delete": that kind makes Swamp mark every record here deleted.
      kind: "action",
      arguments: z.object({
        id: z.string().min(1).describe("Widget id, from set or list."),
      }),
      execute: perform("t3_widget_delete", DeleteResult, storeDeletion),
    },
  },
};
rejectUnknownArguments(behavior);
