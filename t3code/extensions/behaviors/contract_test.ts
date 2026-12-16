// SPDX-License-Identifier: MIT
import {
  assertEquals,
  assertNotEquals,
  assertObjectMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import {
  allBehaviors,
  allMethods,
  MINIMAL,
  NotOffered,
  type Outcome,
  requestProblems,
  serverBehaviors,
  survey,
  toolBehaviors,
} from "../../scripts/exercise.ts";
import { examples } from "../../scripts/json_schema.ts";
import { readSnapshot } from "../../scripts/snapshot.ts";
import { COMMANDS, ROUTES, RPCS, TOOLS } from "../../scripts/surface.ts";
import { child } from "../../../scripts/spec_report.ts";
import { report } from "../reports/t3code_summary.ts";
import { webhook } from "../webhooks/t3code_events.ts";
import { ENVIRONMENT_TOOLS } from "./_lib/client.ts";
import { T3CodeError, T3TransportError } from "./_lib/errors.ts";
import { ConnectionSchema, JsonObject, ReviewSchema } from "./_lib/schemas.ts";
import { ServerConnectionSchema } from "./_lib/server.ts";

const {
  environment,
  forge,
  host,
  ops,
  project,
  runner,
  schedule,
  thread,
  widget,
  workflow,
} = allBehaviors;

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

/** What every method sends, and what it makes of each reply, on this release. */
const snapshot = await readSnapshot();
const outcomes = await survey(snapshot);

const unique = (items: string[]) => [...new Set(items)].sort();
const errorText = ({ method, error }: Outcome) =>
  `${method.label}: ${String((error as Error).message).replace(/\s+/g, " ")}`;

/**
 * What methods offer that the recorded release does not have. T3 Code answers
 * each with an error that names it. Take a line out once a release has it, here
 * and in the README's list under Installation.
 */
const NEWER_THAN_RELEASE = [
  "orchestrator_capabilities refresh: is not a known field",
  "schedule_task sendMode: is not a known field",
  "t3_theme_set sidebarRowLayout: is not a known field",
  "t3_widget_delete is not offered",
  "t3_widget_list is not offered",
  "t3_widget_set is not offered",
];
/** Arguments that are free text here, and checked against a list by T3 Code. */
const CHECKED_THERE = [
  't3_project_update projectIcon.color: is "x", not one of the listed values',
];

Deno.test("T3 Code accepts everything the methods send", () => {
  const wrong = outcomes.flatMap(({ sent }) =>
    sent.flatMap((request) =>
      requestProblems(request).map((problem) => `${request.name} ${problem}`)
    )
  );
  assertEquals(
    unique(wrong),
    [...NEWER_THAN_RELEASE, ...CHECKED_THERE].sort(),
  );
});

/** Arguments that change what a method does with a reply, not what it sends. */
const LOCAL = {
  "host.terminalOpen": ["includeHistory"],
  "host.transcribe": ["name"],
  "ops.getWorkflowDef": ["name"],
  "runner.review": ["failOnQuestion", "failOnReject", "name", "variables"],
  "runner.run": ["failOnQuestion", "name", "variables"],
  "runner.send": ["failOnQuestion", "name", "variables"],
  "thread.lookup": ["rebind"],
  "thread.send": ["failOnQuestion", "variables"],
  "thread.start": ["failOnQuestion", "rebind", "variables"],
  "thread.wait": ["failOnQuestion"],
  "workflow.triggerHook": ["hook", "workflow"],
};

Deno.test("every argument changes what is sent, unless it is used here", () => {
  const usual = new Map<string, string>();
  const same = new Map<string, Map<string, boolean>>();
  for (const { method: { label }, changed, index, local, sent } of outcomes) {
    if (local) continue;
    const key = `${label} ${index}`;
    const text = JSON.stringify(sent.map(({ name, value }) => [name, value]));
    if (!changed) usual.set(key, text);
    else {
      const known = same.get(label) ?? new Map();
      const unchanged = !usual.has(key) || usual.get(key) === text;
      known.set(changed, unchanged && known.get(changed) !== false);
      same.set(label, known);
    }
  }
  const unsent = [...same].map((
    [label, known],
  ) => [label, [...known].flatMap(([name, same]) => same ? [name] : []).sort()])
    .filter(([, names]) => names.length);
  assertEquals(Object.fromEntries(unsent), LOCAL);
});

/** T3 Code's schema allows a task without a webhook, which has no token. */
const WITHOUT_WEBHOOK =
  /^ops\.rotateWebhookToken: .* returned an unexpected result: .*received undefined/;

Deno.test("every reply T3 Code can give is readable", () => {
  const unreadable = outcomes.filter(({ error }) =>
    error && !(error instanceof NotOffered) &&
    (!(error instanceof T3CodeError) || error instanceof T3TransportError)
  ).map(errorText).filter((text) => !WITHOUT_WEBHOOK.test(text));
  assertEquals(unique(unreadable), []);
});

Deno.test("the recorded surface is what the methods use", () => {
  const used = (via: string) =>
    unique(
      outcomes.flatMap(({ sent }) =>
        sent.filter((request) => request.via === via).map(({ name }) => name)
      ),
    );
  assertEquals(used("tool"), TOOLS);
  assertEquals(used("command"), COMMANDS);
  assertEquals(used("rpc"), RPCS);
  // The RPC client asks for a ticket itself, and workflows name their webhooks.
  assertEquals(
    unique([...used("http"), "POST /api/auth/websocket-ticket"]),
    unique([...ROUTES, "POST /x"]),
  );
});

/** Methods and arguments that no local command can stand in for. */
function needsMcp(): string[] {
  const works = new Map<string, boolean>();
  for (const { method: { label }, changed, local, error } of outcomes) {
    if (!local) continue;
    const refused = error instanceof T3CodeError &&
      error.message.startsWith("The local t3 command");
    const key = changed ? `${label} ${changed}` : label;
    works.set(key, works.get(key) || !refused);
  }
  return [...works].flatMap(([key, possible]) => {
    const [label, argument] = key.split(" ");
    return possible || (argument && !works.get(label)) ? [] : [key];
  });
}

Deno.test("descriptions say MCP only exactly where the local command cannot help", () => {
  const isMarked = (text = "") => text.includes("MCP only");
  const marked = Object.entries(toolBehaviors).flatMap(([name, { methods }]) =>
    Object.entries<{ description: string; arguments: z.ZodObject }>(methods)
      .flatMap(([method, { description, arguments: schema }]) => {
        const label = `${name}.${method}`;
        if (isMarked(description)) return [label];
        return Object.entries(propertiesOf(schema)).filter(([, property]) =>
          isMarked(
            z.string().optional().parse(
              JsonObject.parse(property).description,
            ),
          )
        ).map(([argument]) => `${label} ${argument}`);
      })
  );
  assertEquals(marked.sort(), needsMcp().sort());
});

Deno.test("linked environments are offered exactly where T3 Code routes", () => {
  // Their environmentId names the environment to change or to go to.
  const own = ["t3_environment_unlink", "t3_thread_handoff"];
  const routed = Object.entries(snapshot.tools).filter(([name, tool]) =>
    "environmentId" in child(child(tool, "input"), "properties") &&
    !own.includes(name)
  ).map(([name]) => name);
  assertEquals([...ENVIRONMENT_TOOLS].sort(), routed.sort());
});

// Swamp validates `{ ...globalArguments, ...methodArguments }`, so a method
// argument named like a global one silently takes its value when left out.
Deno.test("no method argument shares a name with a global argument", () => {
  const shared = allMethods.flatMap(
    ({ label, globalNames, arguments: schema }) =>
      Object.keys(schema.shape).filter((argument) =>
        globalNames.includes(argument)
      )
        .map((argument) => `${label} ${argument}`),
  );
  assertEquals(shared, []);
});

const GLOBAL_VALUES = {
  transport: "mcp",
  url: "https://t3.example.com/mcp",
  token: "test-token",
  environmentId: "env-1",
  modeLimit: "auto/default",
  t3Bin: "t3",
  baseDir: "/t3",
  timeoutMs: 60_000,
  maxResponseBytes: 65_536,
  threadId: "t-1",
};

Deno.test("every method works with Swamp's merged global arguments and rejects unknown ones", async (t) => {
  for (const method of allMethods) {
    await t.step(method.label, async () => {
      const { arguments: schema, execute, globalNames, label } = method;
      const declared = Object.keys(schema.shape);
      const globalArgs = Object.fromEntries(
        Object.entries(GLOBAL_VALUES)
          .filter(([name]) => globalNames.includes(name)),
      );
      assertEquals(Object.keys(globalArgs).sort(), globalNames.toSorted());
      const merged = { ...globalArgs, ...MINIMAL.get(label) };

      const accepted = schema.safeParse(merged);
      assertEquals(accepted.error?.issues, undefined);
      const received = Object.keys(accepted.data ?? {});
      assertEquals(received.filter((name) => !declared.includes(name)), []);

      const { error } = schema.safeParse({ ...merged, misspelled: "value" });
      assertEquals(
        error?.issues.map((issue) =>
          issue.code === "unrecognized_keys" ? issue.keys : issue.code
        ),
        [["misspelled"]],
      );
      assertEquals(error?.message.includes(GLOBAL_VALUES.token), false);

      // A context without a client: it is refused before any request.
      const replaced = schema.parse({ ...merged, token: "other-token" });
      const refused = await assertRejects(
        () => execute(replaced, { globalArgs }),
        T3CodeError,
        'Unrecognized arguments: "token"',
      );
      assertEquals(refused.message.includes("other-token"), false);

      const described = z.toJSONSchema(schema, { io: "input" });
      assertEquals(described.additionalProperties, false);
      assertEquals(Object.keys(described.properties ?? {}), declared);
    });
  }
});

/** Argument objects whose field names the caller chooses. */
const OPEN_ARGUMENTS = [
  "answers",
  "colors",
  "dark",
  "env",
  "headers",
  "light",
  "options",
  "outputSchema",
  "payload",
  "sidebarRowLayout",
  "variables",
];

Deno.test("nested argument objects reject unknown fields unless they are free-form", () => {
  const open = allMethods.flatMap(({ arguments: schema }) =>
    openObjects(z.toJSONSchema(schema, { io: "input" }))
  );
  assertEquals([...new Set(open)].sort(), OPEN_ARGUMENTS);

  const cases = [
    [forge.methods.writePrGuides, {
      pullRequests: [{ prUrl: "https://example.com/1" }],
    }],
    [runner.methods.run, {
      modelSelection: { instanceId: "i", model: "m", effort: "high" },
    }],
    [thread.methods.start, {
      workspaceStrategy: { type: "worktree", base: "main" },
    }],
    [widget.methods.set, {
      title: "W",
      elements: [{ type: "text", text: "Hi", colour: "red" }],
    }],
    [environment.methods.updateMcpServer, {
      name: "tracker",
      server: { command: "npx", environment: {} },
    }],
  ] as const;
  for (const [{ arguments: schema }, args] of cases) {
    const issues = schema.safeParse(args).error?.issues;
    assertEquals(issues?.map(({ code }) => code), ["unrecognized_keys"]);
  }
});

const propertiesOf = (schema: z.ZodObject) =>
  z.toJSONSchema(schema, { io: "input" }).properties!;

Deno.test("every behavior takes the shared connection arguments", () => {
  const shared = propertiesOf(ConnectionSchema);
  for (const { globalArguments } of Object.values(toolBehaviors)) {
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

Deno.test("every environment API method names the scope it needs", () => {
  for (const { label, description, usesServer } of allMethods) {
    if (!usesServer) continue;
    const called = outcomes.filter(({ method }) => method.label === label)
      .flatMap(({ sent }) => sent);
    const scopes = called.flatMap(({ via, name }) => {
      const found = child(snapshot.api, `${via.toUpperCase()} ${name}`).scopes;
      return Array.isArray(found) ? found.map(String) : [];
    });
    assertEquals(
      description.match(/ Needs (.+)$/)?.[1] ?? "",
      unique(scopes).join(" and "),
      label,
    );
  }
});

Deno.test("the webhook handler knows every event T3 Code sends", () => {
  const events = Object.keys(snapshot.events)
    .filter((name) => !name.startsWith("("));
  const { eventTypes } = webhook.configSchema.shape;
  // Control messages are not listed as events.
  assertEquals(
    eventTypes.unwrap().element.options.toSorted(),
    [...events, "gap", "terminated"].sort(),
  );

  const { requiredHeaders, transform, respond } = webhook.createHandler({});
  for (const name of ["(handshake)", "(delivery)"]) {
    const { signed, headers } = child(snapshot.events, name);
    assertEquals(signed, true);
    assertEquals(
      requiredHeaders.filter((header) =>
        !(headers as string[]).includes(header)
      ),
      [],
    );
  }
  const bodyOf = (name: string) =>
    JsonObject.parse(examples(child(snapshot.events[name], "body"))[0]);
  const handshake = { ...bodyOf("(handshake)"), type: "verification" };
  assertEquals(respond({ body: transform(handshake, {}) })?.body, {
    challenge: "x",
  });
  const delivery = bodyOf("(delivery)");
  const { eventId, timestamp, cursor } = delivery;
  for (const name of events) {
    for (const data of examples(snapshot.events[name])) {
      const event = transform({ ...delivery, name, data }, {});
      assertEquals(event?.event, name);
      assertObjectMatch(event!, { eventId, timestamp, cursor });
      // Without one, a workflow could not tell what happened.
      const status = event && "status" in event ? event.status : null;
      assertNotEquals(status, null, name);
    }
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

Deno.test("every argument says what it is for", () => {
  const silent = Object.entries(allBehaviors).flatMap(([name, behavior]) =>
    Object.entries<{ arguments: z.ZodObject }>({
      ...behavior.methods,
      globalArguments: { arguments: behavior.globalArguments },
    }).flatMap(([method, { arguments: schema }]) =>
      Object.entries(propertiesOf(schema))
        .filter(([, property]) => !JsonObject.parse(property).description)
        .map(([argument]) => `${name} ${method} ${argument}`)
    )
  );
  assertEquals(silent, []);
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

/** Names of the fields that hold an object with undeclared keys. */
function openObjects(node: SchemaNode, name = ""): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((child) => {
      const nested = SchemaNode.safeParse(child);
      return nested.success ? openObjects(nested.data, name) : [];
    });
  }
  const isOpen = node.type === "object" && node.additionalProperties !== false;
  const properties = JsonObject.safeParse(node.properties).data ?? {};
  const children = [
    ...Object.entries(properties),
    ...["items", "anyOf", "oneOf", "allOf", "additionalProperties"]
      .map((key) => [name, node[key]] as const),
  ];
  return [
    ...(isOpen ? [name] : []),
    ...children.flatMap(([key, child]) => {
      const nested = SchemaNode.safeParse(child);
      return nested.success ? openObjects(nested.data, key) : [];
    }),
  ];
}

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

Deno.test("the README names the recorded release as the one tested", async () => {
  const readme = await Deno.readTextFile(
    new URL("../../README.md", import.meta.url),
  );
  const [, tested] = readme.match(/last tested with ([\d.]+\d)\./) ?? [];
  assertEquals(tested, snapshot.release.version);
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
