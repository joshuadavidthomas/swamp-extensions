// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { report } from "../reports/t3code_summary.ts";
import { z } from "npm:zod@4";
import { ENVIRONMENT_TOOLS } from "./_lib/client.ts";
import { ConnectionSchema, JsonObject, ReviewSchema } from "./_lib/schemas.ts";
import { ServerConnectionSchema } from "./_lib/server.ts";
import { behavior as environment } from "./environment.ts";
import { behavior as forge } from "./forge.ts";
import { behavior as host } from "./host.ts";
import { behavior as ops } from "./ops.ts";
import { behavior as project } from "./project.ts";
import { behavior as runner } from "./runner.ts";
import { behavior as schedule } from "./schedule.ts";
import { behavior as thread } from "./thread.ts";
import { behavior as widget } from "./widget.ts";
import { behavior as workflow } from "./workflow.ts";

const behaviors = {
  environment,
  forge,
  project,
  runner,
  schedule,
  thread,
  widget,
  workflow,
};
/** Behaviors that use the environment API instead of MCP tools. */
const serverBehaviors = { host, ops };
const allBehaviors = { ...behaviors, ...serverBehaviors };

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
  | Mismatched<typeof environment.methods>
  | Mismatched<typeof forge.methods>
  | Mismatched<typeof host.methods>
  | Mismatched<typeof ops.methods>
  | Mismatched<typeof project.methods>
  | Mismatched<typeof schedule.methods>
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

/**
 * Arguments of the tools each later method forwards to, from pingdotgg/t3code
 * at 5f99511697c2eec72ab57a700d6a4f24269caf28.
 */
const FORWARDED = {
  t3_project_list: [project.methods.list, "environmentId cursor limit"],
  t3_project_read: [project.methods.read, "environmentId projectId"],
  t3_project_create: [
    project.methods.create,
    "environmentId title workspaceRoot createWorkspaceRootIfMissing defaultModelSelection scripts trackedFolders",
  ],
  t3_project_update: [
    project.methods.update,
    "environmentId projectId title workspaceRoot defaultModelSelection autoPull projectIcon faviconPath defaultThreadEnvMode scripts trackedFolders pinned archived",
  ],
  t3_project_delete: [project.methods.delete, "environmentId projectId force"],
  t3_project_clone: [
    project.methods.clone,
    "environmentId provider repository remoteUrl destinationPath protocol",
  ],
  t3_worktree_list: [
    project.methods.listWorktrees,
    "environmentId threadId query cursor limit refKind includeMatchingRemoteRefs",
  ],
  schedule_task: [
    schedule.methods.create,
    "environmentId projectId prompt schedule title enabled bindToCurrentThread freshSession sendMode clientRequestId scheduledTaskId",
  ],
  list_scheduled_tasks: [
    schedule.methods.list,
    "environmentId projectId scheduledTaskId",
  ],
  delete_scheduled_task: [
    schedule.methods.delete,
    "environmentId scheduledTaskId",
  ],
  // runNow sends scheduledTaskId as taskId, the name this one tool uses.
  run_scheduled_task_now: [
    schedule.methods.runNow,
    "environmentId scheduledTaskId",
  ],
  t3_environment_read: [environment.methods.read, "environmentId"],
  t3_environment_links: [environment.methods.listLinks, ""],
  // unlink sends linkedEnvironmentId as environmentId.
  t3_environment_unlink: [environment.methods.unlink, "linkedEnvironmentId"],
  t3_environment_preferences_update: [
    environment.methods.updatePreferences,
    "environmentId defaultThreadEnvMode newWorktreesStartFromOrigin enableProviderUpdateChecks backgroundActivity sourceControlWritingStyle",
  ],
  t3_mcp_servers_read: [
    environment.methods.listMcpServers,
    "environmentId projectId",
  ],
  t3_mcp_server_update: [
    environment.methods.updateMcpServer,
    "environmentId projectId name server",
  ],
  t3_theme_read: [environment.methods.readTheme, "themeId"],
  t3_theme_set: [
    environment.methods.setTheme,
    "themeId theme appearance sidebarRowLayout",
  ],
  // Methods that take prUrl send it as url.
  link_pull_request: [
    forge.methods.linkPr,
    "environmentId threadId prUrl repository number host",
  ],
  link_pull_requests: [forge.methods.linkPrs, "environmentId threadId urls"],
  unlink_pull_request: [
    forge.methods.unlinkPr,
    "environmentId threadId prUrl repository number host",
  ],
  unlink_pull_requests: [
    forge.methods.unlinkPrs,
    "environmentId threadId states",
  ],
  list_thread_pull_requests: [
    forge.methods.listThreadPrs,
    "environmentId threadId states cursor",
  ],
  watch_pull_request: [
    forge.methods.watchPr,
    "environmentId threadId prUrl repository number host until",
  ],
  unwatch_pull_request: [
    forge.methods.unwatchPr,
    "environmentId threadId prUrl repository number host",
  ],
  read_pull_request_guide: [
    forge.methods.readPrGuide,
    "environmentId prUrl repository number host",
  ],
  write_pull_request_guides: [
    forge.methods.writePrGuides,
    "environmentId pullRequests",
  ],
} satisfies Record<string, [{ arguments: z.ZodObject }, accepted: string]>;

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

Deno.test("later behaviors forward only arguments T3 Code accepts", () => {
  for (const [tool, [method, names]] of Object.entries(FORWARDED)) {
    const accepted = new Set(names.split(" "));
    const unknown = Object.keys(method.arguments.shape)
      .filter((name) => !accepted.has(name));
    assertEquals(unknown, [], tool);
  }
  const covered = Object.values(FORWARDED).map(([method]) => method);
  for (const { methods } of [environment, forge, project, schedule]) {
    for (const [name, method] of Object.entries(methods)) {
      assertEquals(covered.includes(method), true, name);
    }
  }
});

Deno.test("linked environments are offered exactly where T3 Code routes", () => {
  for (const [tool, [, names]] of Object.entries(FORWARDED)) {
    const routes = names.split(" ").includes("environmentId");
    assertEquals(ENVIRONMENT_TOOLS.has(tool), routes, tool);
  }
});

// Swamp validates `{ ...globalArguments, ...methodArguments }`, so a method
// argument named like a global one silently takes its value when left out.
Deno.test("no method argument shares a name with a global argument", () => {
  const shared = Object.entries(allBehaviors).flatMap(
    ([name, { globalArguments, methods }]) =>
      Object.entries<{ arguments: z.ZodObject }>(methods).flatMap(
        ([method, { arguments: schema }]) =>
          Object.keys(schema.shape)
            .filter((argument) => argument in globalArguments.shape)
            .map((argument) => `${name}.${method} ${argument}`),
      ),
  );
  assertEquals(shared, []);
});

const propertiesOf = (schema: z.ZodObject) =>
  z.toJSONSchema(schema, { io: "input" }).properties!;

Deno.test("every behavior takes the shared connection arguments", () => {
  const shared = propertiesOf(ConnectionSchema);
  for (const { globalArguments } of Object.values(behaviors)) {
    const { threadId: _own, ...properties } = propertiesOf(globalArguments);
    assertEquals(properties, shared);
    assertEquals(shared.token, { ...shared.token as object, sensitive: true });
  }
});

Deno.test("environment API behaviors take the same connection arguments", () => {
  const shared = propertiesOf(ServerConnectionSchema);
  for (const { globalArguments } of Object.values(serverBehaviors)) {
    assertEquals(propertiesOf(globalArguments), shared);
  }
  assertEquals((shared.token as { sensitive: boolean }).sensitive, true);
});

/** Scopes from RpcAuthorization.ts and clientRpcPermissions.ts at f2a767ef. */
const SCOPES = new Map<string, Record<string, string>>([
  ["host", {
    previewList: "orchestration:read",
    previewOpen: "preview:operate",
    previewClose: "preview:operate",
    deviceList: "orchestration:read",
    deviceDetail: "orchestration:read",
    deviceOpen: "orchestration:operate",
    deviceClose: "orchestration:operate",
    deviceShutdown: "orchestration:operate",
    deviceAction: "orchestration:operate",
    terminalOpen: "terminal:operate",
    terminalWrite: "terminal:operate",
    terminalClose: "terminal:operate",
    voiceStatus: "orchestration:operate",
    transcribe: "orchestration:operate",
  }],
  ["ops", {
    usageSummary: "diagnostics:read",
    refreshUsageRates: "diagnostics:read",
    hostResources: "orchestration:read",
    databaseStorage: "orchestration:read",
    traceDiagnostics: "diagnostics:read",
    storageCleanup: "settings:write",
    createGuestShare: "access:write and orchestration:read",
    turnDiff: "orchestration:read",
    threadDiff: "orchestration:read",
    getWorkflowDef: "filesystem:read",
    saveWorkflowDef: "terminal:operate",
    deleteWorkflowDef: "terminal:operate",
    webhookDeliveries: "orchestration:operate",
    rotateWebhookToken: "orchestration:operate",
  }],
]);

Deno.test("every environment API method names the scope it needs", () => {
  for (const [name, { methods }] of Object.entries(serverBehaviors)) {
    const named = Object.entries(methods)
      .filter(([method]) => method !== "serverInfo")
      .map(([method, { description }]) => [
        method,
        description.match(/ Needs (.+)$/)?.[1],
      ]);
    assertEquals(Object.fromEntries(named), SCOPES.get(name));
  }
});

Deno.test("launch arguments agree wherever a thread is started", () => {
  const pick = (schema: z.ZodObject, omit: string[]) => {
    const entries = Object.entries(propertiesOf(schema));
    return Object.fromEntries(entries.filter(([key]) => !omit.includes(key)));
  };
  const run = pick(runner.methods.run.arguments, ["name"]);
  assertEquals(pick(thread.methods.start.arguments, ["rebind"]), run);
  const { wait: _wait, outputSchema: _run, ...shared } = run;
  const own = ["name", "failOnReject", "outputSchema"];
  assertEquals(pick(runner.methods.review.arguments, own), shared);
});

Deno.test("stored reviews keep the fields agents are asked for", () => {
  const stored = propertiesOf(runner.resources.review.schema);
  assertEquals(stored.findings, propertiesOf(ReviewSchema).findings);
});

Deno.test("webhook paths are stored as secrets", () => {
  const { hook, hooks } = workflow.resources;
  assertEquals(hook.schema.shape.path.meta()?.sensitive, true);
  assertEquals("path" in hooks.schema.shape.hooks.element.shape, false);
  const { url } = schedule.resources.webhook.schema.shape;
  assertEquals(url.meta()?.sensitive, true);
});

Deno.test("environment API secrets are stored only as secrets", () => {
  const marked = (
    { resources }: { resources: Record<string, { schema: z.ZodObject }> },
  ) =>
    Object.entries(resources).flatMap(([name, { schema }]) =>
      sensitivePaths(z.toJSONSchema(schema).properties)
        .map((path) => name + path)
    );
  assertEquals(marked(ops), ["guestShare/url", "webhook/url", "webhook/path"]);
  assertEquals(marked(host), ["terminalHistory/history"]);
});

const SchemaNode = z.union([JsonObject, z.array(z.unknown())]);
type SchemaNode = z.output<typeof SchemaNode>;

/** Paths of every schema node marked sensitive. */
function sensitivePaths(
  node: SchemaNode | undefined,
  path = "",
): string[] {
  if (!node) return [];
  if (Array.isArray(node)) {
    return node.flatMap((child, index) => {
      const nested = SchemaNode.safeParse(child);
      return nested.success
        ? sensitivePaths(nested.data, `${path}/${index}`)
        : [];
    });
  }
  const here = node.sensitive === true ? [path] : [];
  const below = Object.entries(node).flatMap(([key, child]) => {
    const nested = SchemaNode.safeParse(child);
    return nested.success ? sensitivePaths(nested.data, `${path}/${key}`) : [];
  });
  return [...here, ...below];
}

Deno.test("arguments that can hold a credential are marked sensitive", () => {
  const marked = (schema: z.ZodObject) =>
    sensitivePaths(propertiesOf(schema)).map((path) => path.split("/").at(-1));
  assertEquals(
    marked(environment.methods.updateMcpServer.arguments).sort(),
    ["args", "clientSecret", "env", "headers", "url"],
  );
  assertEquals(marked(schedule.methods.create.arguments), ["secret"]);
  assertEquals(marked(project.methods.clone.arguments), ["remoteUrl"]);
  assertEquals(marked(host.methods.terminalOpen.arguments), ["env"]);
  assertEquals(marked(host.methods.terminalWrite.arguments), ["data"]);
  assertEquals(marked(host.methods.previewOpen.arguments), ["pageUrl"]);
  assertEquals(marked(host.methods.deviceAction.arguments), ["url"]);
  assertEquals(marked(host.methods.transcribe.arguments), ["audio"]);
});

/** Methods that only look, which Swamp runs without the behavior's lock. */
const READ_ONLY = new Map<string, Record<string, "read" | "list">>([
  ["environment", {
    read: "read",
    listLinks: "list",
    listMcpServers: "list",
    readTheme: "read",
  }],
  ["forge", { listThreadPrs: "list", readPrGuide: "read" }],
  ["host", { previewList: "list", deviceDetail: "read", voiceStatus: "read" }],
  ["ops", {
    serverInfo: "read",
    usageSummary: "read",
    hostResources: "read",
    databaseStorage: "read",
    traceDiagnostics: "read",
    turnDiff: "read",
    threadDiff: "read",
    getWorkflowDef: "read",
    webhookDeliveries: "list",
  }],
  ["project", { list: "list", read: "read", listWorktrees: "list" }],
  ["runner", { capabilities: "read", list: "list", search: "list" }],
  ["schedule", { list: "list" }],
  ["thread", { read: "read" }],
  ["widget", { list: "list" }],
  ["workflow", {
    list: "list",
    read: "read",
    questions: "list",
    storeList: "list",
  }],
]);

Deno.test("every method declares its kind, and none deletes every record", () => {
  for (const [name, { methods }] of Object.entries(allBehaviors)) {
    const kinds = Object.entries<{ kind?: string }>(methods)
      .map(([method, { kind }]) => [method, kind]);
    // Swamp marks every record of an instance deleted after a "delete" method,
    // and each of these instances can hold records of many items.
    const changing = ["create", "update", "action"];
    const readOnly = kinds.filter(([, kind]) => !changing.includes(kind!));
    assertEquals(Object.fromEntries(readOnly), READ_ONLY.get(name), name);
  }
});

Deno.test("the summary report runs where it has something to show", () => {
  const reporting = Object.entries(allBehaviors)
    .filter(([, behavior]) => "reports" in behavior)
    .map(([name, behavior]) => [
      name,
      (behavior as { reports?: string[] }).reports,
    ]);
  assertEquals(
    Object.fromEntries(reporting),
    Object.fromEntries(
      ["ops", "runner", "thread", "workflow"]
        .map((name) => [name, [report.name]]),
    ),
  );
});

Deno.test("records never use the old name for when they were stored", () => {
  for (const [name, { resources }] of Object.entries(allBehaviors)) {
    for (const [spec, { schema }] of Object.entries(resources)) {
      assertEquals("observedAt" in schema.shape, false, `${name} ${spec}`);
    }
  }
});

Deno.test("versions and entry points match the manifest", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  for (const [name, { type, version }] of Object.entries(allBehaviors)) {
    assertEquals(type, `@josh/t3code/${name}`);
    assertEquals(manifest.includes(`version: "${version}"`), true);
    assertEquals(manifest.includes(`extensions/behaviors/${name}.ts`), true);
  }
});
