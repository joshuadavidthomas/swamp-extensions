// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./workflow.ts";

const { methods, resources } = behavior;
const run = {
  runId: "run-1",
  workflow: "triage",
  version: 1,
  title: "Issue 42",
  status: "waiting",
  detail: null,
  result: null,
  parentRunId: null,
  startedAt: "2026-12-15T00:00:00Z",
  updatedAt: "2026-12-15T00:00:00Z",
  endedAt: null,
};
const detail = { run, steps: [{ name: "ask", kind: "ask" }] };
const hook = (name: string) => ({
  workflow: "triage",
  name,
  path: `/hooks/wf/${name}`,
});

Deno.test("run actions store the run they return", async (t) => {
  const cases = [
    ["start", "start", { workflow: "triage", idempotencyKey: "k", input: 1 }],
    ["read", "read", { runId: "run-1" }],
    ["resume", "resume", { runId: "run-1" }],
    ["cancel", "cancel", { runId: "run-1", reason: "Done" }],
    ["withdraw", "withdraw", { runId: "run-1", wait: "ask" }],
  ] as const;
  for (const [method, action, args] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ t3_workflow: [detail] });
      await methods[method].execute(args, ctx);
      assertEquals(backend.calls[0].args, { action, ...args });
      assertEquals(written()[0].name, "run-run-1");
      resources.run.schema.parse(written()[0].data);
    });
  }
});

Deno.test("listings are stored and say when they are cut short", async (t) => {
  const question = { runId: "run-1", name: "ask", request: {}, askedAt: "now" };
  const cases = [
    ["list", "list", "runs", { runs: [run], more: true }],
    ["questions", "questions", "questions", { questions: [question] }],
    ["storeList", "store", "entries", { entries: [{ key: "a", value: 1 }] }],
  ] as const;
  for (const [method, action, spec, reply] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ t3_workflow: [reply] });
      await methods[method].execute({}, ctx);
      const [{ specName, data }] = written();
      assertEquals([backend.calls[0].args.action, specName], [action, spec]);
      assertEquals(data.truncated, method === "list" ? true : undefined);
      resources[spec].schema.parse(data);
    });
  }
});

Deno.test("hooks keeps each path in its own secret record", async () => {
  const { ctx, written } = setup({
    t3_workflow: [{
      hooks: [
        hook("push"),
        hook("tag"),
        { workflow: "build-prod", name: "push", path: "/hooks/bp/push" },
        { workflow: "build", name: "prod-push", path: "/hooks/b/prod-push" },
      ],
    }],
  });
  const { dataHandles } = await methods.hooks.execute({}, ctx);
  assertEquals(dataHandles.length, 5);
  const [push, tag, bp, bpp, listing] = written();
  assertEquals(new Set([push.name, tag.name, bp.name, bpp.name]).size, 4);
  assertEquals(resources.hook.schema.parse(push.data).path, "/hooks/wf/push");
  assertEquals(resources.hook.schema.parse(bp.data).path, "/hooks/bp/push");
  assertEquals(
    resources.hook.schema.parse(bpp.data).path,
    "/hooks/b/prod-push",
  );
  assertEquals(resources.hooks.schema.parse(listing.data).hooks, [
    { workflow: "triage", name: "push", record: push.name },
    { workflow: "triage", name: "tag", record: tag.name },
    { workflow: "build-prod", name: "push", record: bp.name },
    { workflow: "build", name: "prod-push", record: bpp.name },
  ]);
  assertEquals(JSON.stringify(listing).includes("/hooks/"), false);
});

Deno.test("hooks without a vault fails without quoting a path", async () => {
  const { ctx, written } = setup({ t3_workflow: [{ hooks: [hook("push")] }] });
  ctx.writeResource = (_spec, _name, data) =>
    Promise.reject(new Error(`No vault for ${JSON.stringify(data)}`));
  const error = await assertRejects(
    () => methods.hooks.execute({}, ctx),
    T3CodeError,
    "has a vault",
  );
  assertEquals(Deno.inspect(error).includes("/hooks/wf"), false);
  assertEquals(written(), []);
});

Deno.test("signal needs one complete address", async () => {
  const { ctx, backend, written } = setup({
    t3_workflow: [{ delivery: "delivered", alreadyDelivered: true }],
  });
  const bad = [
    { value: 1 },
    { value: 1, runId: "r" },
    { value: 1, runId: "r", wait: "w", channel: "c" },
    { value: 1, runId: "r", wait: "w", workflow: "x", channel: "c" },
  ];
  for (const args of bad) {
    await assertRejects(
      () => methods.signal.execute(args, ctx),
      T3CodeError,
      "Address a signal",
    );
  }
  assertEquals(backend.calls, []);
  await methods.signal.execute({ value: 1, runId: "r", wait: "w" }, ctx);
  resources.signal.schema.parse(written()[0].data);
});

Deno.test("store changes record the key and value", async () => {
  const { ctx, backend, written } = setup({ t3_workflow: [{ entries: [] }] });
  await methods.storeSet.execute({ key: "a/b", value: false }, ctx);
  await methods.storeDelete.execute({ key: "a/b" }, ctx);
  assertEquals(
    backend.calls.map(({ args }) => args.action),
    ["store_set", "store_delete"],
  );
  assertEquals(
    written().map(({ name, data }) => [name, data.value, data.deleted]),
    [["entry-a-b", false, false], ["entry-a-b", null, true]],
  );
});

Deno.test("triggerHook posts to the hook without storing its path", async () => {
  const requests: [string, RequestInit | undefined][] = [];
  const { ctx, written } = setup({ t3_workflow: [{ hooks: [hook("push")] }] }, {
    fetch: (url, init) => {
      requests.push([url, init]);
      return Promise.resolve(Response.json({ runId: "run-9" }));
    },
  });
  await methods.triggerHook.execute(
    methods.triggerHook.arguments.parse({
      workflow: "triage",
      payload: { n: 1 },
      headers: { "x-github-delivery": "d-1" },
    }),
    ctx,
  );
  const [[url, init]] = requests;
  assertEquals(url, "https://t3.example.com/hooks/wf/push");
  assertEquals(init?.body, '{"n":1}');
  assertEquals(new Headers(init?.headers).get("x-github-delivery"), "d-1");
  assertEquals(new Headers(init?.headers).get("authorization"), null);
  const [{ data }] = written();
  assertEquals(data.runId, "run-9");
  assertEquals(JSON.stringify(data).includes("/hooks/"), false);
});

Deno.test("triggerHook needs a single matching hook", async () => {
  const args = { workflow: "triage", payload: {}, headers: {} };
  const several = setup({
    t3_workflow: [{ hooks: [hook("push"), hook("tag")] }],
  });
  await assertRejects(
    () => methods.triggerHook.execute(args, several.ctx),
    T3CodeError,
    "push, tag",
  );
  await assertRejects(
    () => methods.triggerHook.execute({ ...args, hook: "x" }, several.ctx),
    T3CodeError,
    "no hook named x",
  );
});

Deno.test("workflow calls never fall back from a linked environment", async () => {
  const { ctx, backend } = setup({ t3_workflow: [detail] }, {
    globals: { environmentId: "env-2" },
  });
  await assertRejects(
    () => methods.read.execute({ runId: "run-1" }, ctx),
    T3CodeError,
    "cannot act in a linked environment",
  );
  assertEquals(backend.calls, []);
});
