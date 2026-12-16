// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import type { JsonRecord } from "./_lib/schemas.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./schedule.ts";

const { methods, resources } = behavior;
const SECRET_URL = "https://relay.example.com/hooks/secret-path";
const task = {
  scheduledTaskId: "task-1",
  title: "Nightly",
  prompt: "Update dependencies.",
  enabled: true,
  projectId: "project-1",
  boundThreadId: null,
  freshSession: false,
  sendMode: "queue",
  schedule: { type: "interval", everyMs: 3_600_000 },
  nextRunAt: "2026-12-16T02:30:00Z",
  lastRunStatus: "never",
};
const webhookTask = {
  ...task,
  schedule: {
    type: "webhook",
    signature: {
      header: "x-signature",
      encoding: "hex",
      prefix: "",
      secret: "hunter2",
    },
  },
  webhookSignature: "set",
  webhookUrl: SECRET_URL,
};
const create = (args: JsonRecord) => methods.create.arguments.parse(args);
const fresh = {
  projectId: "project-1",
  prompt: "Go.",
  schedule: task.schedule,
};

Deno.test("create forwards every kind of schedule unchanged", async (t) => {
  const schedules = [
    { type: "interval", everyMs: 60_000 },
    { type: "fixed_time", timeOfDay: "02:30", weekdays: [1, 5] },
    { type: "once", runAt: "2027-01-01T09:00:00-06:00" },
    {
      type: "webhook",
      signature: {
        header: "x-signature",
        encoding: "hex",
        prefix: "sha256=",
        secret: "s",
      },
      dedupe: { replayKey: "{{body.id}}" },
      filters: [
        { path: "body.action", op: "in", value: ["opened"] },
        { path: "headers.x-event", op: "exists" },
      ],
    },
  ];
  for (const schedule of schedules) {
    await t.step(schedule.type, async () => {
      const { ctx, backend, written } = setup({ schedule_task: [task] });
      const args = { ...fresh, schedule };
      await methods.create.execute(create(args), ctx);
      assertEquals(backend.calls[0].args, args);
      assertEquals(written().map(({ name }) => name), ["task-task-1"]);
      resources.task.schema.parse(written()[0].data);
    });
  }
});

Deno.test("schedules T3 Code would refuse are refused first", () => {
  const bad = [
    { type: "interval", everyMs: 1_000 },
    { type: "fixed_time", timeOfDay: "25:00" },
    { type: "once", runAt: "2027-01-01T09:00:00" },
    { type: "webhook", filters: [{ path: "cookies.x", op: "exists" }] },
  ];
  for (const schedule of bad) {
    const parsed = methods.create.arguments.safeParse({ ...fresh, schedule });
    assertEquals(parsed.success, false);
  }
});

Deno.test("a webhook URL is stored only in its secret field", async () => {
  const { ctx, written } = setup({ schedule_task: [webhookTask] });
  const { dataHandles } = await methods.create.execute(create(fresh), ctx);
  assertEquals(dataHandles.length, 2);
  const [saved, webhook] = written();
  resources.task.schema.parse(saved.data);
  const stored = JSON.stringify(saved);
  assertEquals(stored.includes("secret-path"), false);
  assertEquals(stored.includes("hunter2"), false);
  assertEquals(webhook.name, "webhook-task-1");
  assertEquals(resources.webhook.schema.parse(webhook.data).url, SECRET_URL);
});

Deno.test("without a vault, the task is kept and the URL is not shown", async () => {
  const { ctx, written } = setup({ schedule_task: [webhookTask] });
  const write = ctx.writeResource;
  ctx.writeResource = (spec, name, data) =>
    spec === "webhook"
      ? Promise.reject(new Error(`No vault for ${JSON.stringify(data)}`))
      : write(spec, name, data);
  const error = await assertRejects(
    () => methods.create.execute(create(fresh), ctx),
    T3CodeError,
    "Do not create the task again",
  );
  assertEquals(Deno.inspect(error).includes("secret-path"), false);
  assertEquals(written().map(({ specName }) => specName), ["task"]);
});

Deno.test("an update sends only the settings given", async () => {
  const { ctx, backend } = setup({ schedule_task: [task] });
  const args = { scheduledTaskId: "task-1", enabled: false };
  await methods.create.execute(create(args), ctx);
  assertEquals(backend.calls[0].args, args);
});

Deno.test("incomplete or ignored settings are refused before any call", async () => {
  const { ctx, backend } = setup({ schedule_task: [task] });
  const cases = [
    [{ prompt: "Go." }, "projectId, schedule"],
    [{ scheduledTaskId: "task-1", projectId: "p" }, "projectId"],
    [{ scheduledTaskId: "task-1", clientRequestId: "k" }, "clientRequestId"],
  ] as const;
  for (const [args, message] of cases) {
    await assertRejects(
      () => methods.create.execute(create(args), ctx),
      T3CodeError,
      message,
    );
  }
  assertEquals(backend.calls, []);
});

Deno.test("list never stores a webhook URL", async () => {
  const { ctx, written } = setup({
    list_scheduled_tasks: [{ tasks: [webhookTask] }],
  });
  await methods.list.execute({ projectId: "project-1" }, ctx);
  const [{ data }] = written();
  resources.tasks.schema.parse(data);
  assertEquals(JSON.stringify(data).includes("secret-path"), false);
});

Deno.test("delete drops the stored task and webhook", async () => {
  const { ctx, written } = setup({
    delete_scheduled_task: [{ scheduledTaskId: "task-1", deleted: true }],
  });
  const deleted: string[] = [];
  ctx.deleteResource = (name) => {
    deleted.push(name);
    return Promise.resolve();
  };
  await methods.delete.execute({ scheduledTaskId: "task-1" }, ctx);
  assertEquals(deleted, ["task-task-1", "webhook-task-1"]);
  resources.deletion.schema.parse(written()[0].data);
});

const started = {
  taskId: "task-1",
  threadId: "thread-1",
  link: "https://app.example.com/thread-1",
  lastRunStatus: "running",
  lastRunError: null,
  runCount: 1,
  nextRunAt: null,
};

Deno.test("runNow records the thread it started", async () => {
  const { ctx, backend, written } = setup({
    run_scheduled_task_now: [started],
  });
  await methods.runNow.execute({ scheduledTaskId: "task-1" }, ctx);
  assertEquals(backend.calls[0].args, { taskId: "task-1" });
  const run = resources.run.schema.parse(written()[0].data);
  assertEquals(run.scheduledTaskId, "task-1");
  assertEquals([run.threadId, run.lastRunQueued], ["thread-1", false]);
});

Deno.test("runNow fails when nothing started, after recording why", async () => {
  const { ctx, written } = setup({
    run_scheduled_task_now: [{
      ...started,
      threadId: null,
      link: undefined,
      lastRunStatus: "failed",
      lastRunError: "No model.",
    }],
  });
  await assertRejects(
    () => methods.runNow.execute({ scheduledTaskId: "task-1" }, ctx),
    T3CodeError,
    "did not start. No model.",
  );
  resources.run.schema.parse(written()[0].data);
});
