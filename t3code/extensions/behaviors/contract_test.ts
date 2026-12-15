// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import { ConnectionSchema, ReviewSchema } from "./_lib/schemas.ts";
import { behavior as runner } from "./runner.ts";
import { behavior as thread } from "./thread.ts";
import { behavior as widget } from "./widget.ts";
import { behavior as workflow } from "./workflow.ts";

const behaviors = { runner, thread, widget, workflow };

/** Methods whose handler would reject arguments its own schema produces. */
type Mismatched<M> = {
  [K in keyof M]: M[K] extends {
    arguments: infer S extends z.ZodType;
    // deno-lint-ignore no-explicit-any
    execute: (args: infer A, ctx: any) => unknown;
  } ? z.output<S> extends A ? never : K
    : K;
}[keyof M];
type AnyMismatch =
  | Mismatched<typeof runner.methods>
  | Mismatched<typeof thread.methods>
  | Mismatched<typeof widget.methods>
  | Mismatched<typeof workflow.methods>;
// Fails to compile, naming the methods, when any mismatch.
const _handlersMatch: [AnyMismatch] extends [never] ? true : AnyMismatch = true;

/**
 * Argument names each tool accepts, from pingdotgg/t3code at
 * 54595428c8000663ee8dccff523de0dbf646606b. T3 Code refuses any other name.
 */
const TOOL_ARGUMENTS = {
  launch:
    "environmentId projectId scratch title generateTitle modelSelection runtimeMode interactionMode workspaceStrategy message attachments outputSchema clientRequestId notifyOnCompletion",
  send:
    "environmentId threadId message mode freshContext outputSchema clientRequestId",
  capabilities: "environmentId search refresh",
  list:
    "environmentId projectId allProjects statuses titleContains settled snoozed includeSubagents cursor limit",
  search: "environmentId query limit projectId",
  read:
    "environmentId threadId itemId textOffset view afterPosition beforePosition limit runLimit maxCharsPerItem",
  wait:
    "environmentId threadId runId timeoutMs untilDelegatedWorkSettled untilOutput",
  interrupt: "environmentId threadId runId reason stop clientRequestId",
  forceStop: "environmentId threadId runId",
  organize: "environmentId threadId action snoozedUntil",
  configure: "environmentId threadId modelSelection",
  queue:
    "action environmentId threadId queuedRunId text beforeRunId targetRunId cursor limit",
  widgetSet: "id title elements",
  widgetDelete: "id",
  workflow:
    "action workflow input idempotencyKey runId status tag subject kind wait key channel value signalId reason before limit",
};

/** Arguments this extension consumes instead of forwarding. */
const LOCAL = new Set(
  "name prompt promptFile variables files extraNotes wait waitTimeoutMs failOnQuestion failOnReject rebind"
    .split(" "),
);

function unknownArguments(
  method: { arguments: z.ZodObject },
  tool: keyof typeof TOOL_ARGUMENTS,
): string[] {
  const accepted = new Set(TOOL_ARGUMENTS[tool].split(" "));
  return Object.keys(method.arguments.shape)
    .filter((name) =>
      !accepted.has(name) && (tool === "workflow" || !LOCAL.has(name))
    );
}

Deno.test("forwarded arguments all exist in T3 Code", () => {
  const { triggerHook: _local, ...workflowMethods } = workflow.methods;
  const unknown = [
    unknownArguments(runner.methods.run, "launch"),
    unknownArguments(runner.methods.review, "launch"),
    unknownArguments(runner.methods.send, "send"),
    unknownArguments(runner.methods.capabilities, "capabilities"),
    unknownArguments(runner.methods.list, "list"),
    unknownArguments(runner.methods.search, "search"),
    unknownArguments(thread.methods.start, "launch"),
    unknownArguments(thread.methods.send, "send"),
    unknownArguments(thread.methods.wait, "wait"),
    unknownArguments(thread.methods.read, "read"),
    unknownArguments(thread.methods.configure, "configure"),
    unknownArguments(thread.methods.interrupt, "interrupt"),
    unknownArguments(thread.methods.forceStop, "forceStop"),
    unknownArguments(thread.methods.organize, "organize"),
    unknownArguments(thread.methods.queue, "queue"),
    unknownArguments(widget.methods.set, "widgetSet"),
    unknownArguments(widget.methods.delete, "widgetDelete"),
    ...Object.values(workflowMethods)
      .map((method) => unknownArguments(method, "workflow")),
  ];
  assertEquals(unknown.flat(), []);
});

const shapeOf = (schema: z.ZodObject) =>
  z.toJSONSchema(schema, { io: "input" }).properties!;

Deno.test("every behavior takes the shared connection arguments", () => {
  const shared = shapeOf(ConnectionSchema);
  for (const { globalArguments } of Object.values(behaviors)) {
    const { threadId: _own, ...properties } = shapeOf(globalArguments);
    assertEquals(properties, shared);
    assertEquals(shared.token, { ...shared.token as object, sensitive: true });
  }
});

Deno.test("launch arguments agree wherever a thread is started", () => {
  const pick = (schema: z.ZodObject, omit: string[]) => {
    const entries = Object.entries(shapeOf(schema));
    return Object.fromEntries(entries.filter(([key]) => !omit.includes(key)));
  };
  const run = pick(runner.methods.run.arguments, ["name"]);
  assertEquals(pick(thread.methods.start.arguments, ["rebind"]), run);
  const { wait: _wait, outputSchema: _run, ...shared } = run;
  const own = ["name", "failOnReject", "outputSchema"];
  assertEquals(pick(runner.methods.review.arguments, own), shared);
});

Deno.test("stored reviews keep the fields agents are asked for", () => {
  const stored = shapeOf(runner.resources.review.schema);
  assertEquals(stored.findings, shapeOf(ReviewSchema).findings);
});

Deno.test("webhook paths are stored as secrets", () => {
  const { hooks } = workflow.resources.hooks.schema.shape;
  assertEquals(hooks.element.shape.path.meta()?.sensitive, true);
});

Deno.test("versions and entry points match the manifest", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  for (const [name, { type, version }] of Object.entries(behaviors)) {
    assertEquals(type, `@josh/t3code/${name}`);
    assertEquals(manifest.includes(`version: "${version}"`), true);
    assertEquals(manifest.includes(`extensions/behaviors/${name}.ts`), true);
  }
});
