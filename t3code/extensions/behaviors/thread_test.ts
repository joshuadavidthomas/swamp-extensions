// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./_lib/errors.ts";
import {
  launched,
  page,
  reply,
  setup,
  type ToolCall,
  waited,
} from "./_lib/test_support.ts";
import { behavior } from "./thread.ts";

const { methods, resources } = behavior;
const state = {
  threadId: "thread-1",
  environmentId: null,
  link: launched.link,
  runId: "run-1",
  status: "completed",
};
const bound = { stored: { state } };
const followed = {
  t3_thread_wait: [waited()],
  t3_thread_read: [page()],
};

Deno.test("start binds the thread and records its run", async () => {
  const { ctx, written } = setup({
    t3_thread_launch: [launched],
    ...followed,
  });
  const args = methods.start.arguments.parse({ prompt: "Go." });
  await methods.start.execute(args, ctx);
  const { name, data } = written().at(-1)!;
  assertEquals([name, data.threadId, data.reply], [
    "state",
    "thread-1",
    "Done.",
  ]);
  resources.state.schema.parse(data);
});

Deno.test("start refuses a bound instance unless told to rebind", async () => {
  const { ctx, backend } = setup({
    t3_thread_launch: [{ ...launched, threadId: "thread-2" }],
  }, bound);
  const args = methods.start.arguments.parse({ prompt: "Go.", wait: false });
  await assertRejects(
    () => methods.start.execute(args, ctx),
    T3CodeError,
    "bound to thread thread-1",
  );
  assertEquals(backend.calls, []);
  await methods.start.execute({ ...args, rebind: true }, ctx);
  assertEquals(backend.calls.length, 1);
});

Deno.test("lookup binds threadId and refreshes it later", async () => {
  const replies = { t3_thread_read: [page({ status: "idle" })] };
  const first = setup(replies, { globals: { threadId: "thread-1" } });
  await methods.lookup.execute({ rebind: false }, first.ctx);
  assertEquals(first.written()[0].data.status, "idle");

  const later = setup(replies, bound);
  await methods.lookup.execute({ rebind: false }, later.ctx);
  assertEquals(later.backend.calls[0].args.threadId, "thread-1");

  const none = setup(replies);
  await assertRejects(
    () => methods.lookup.execute({ rebind: false }, none.ctx),
    T3CodeError,
    "Set threadId",
  );
});

Deno.test("no method acts on a thread other than the bound one", async (t) => {
  const mismatches = [
    { globals: { threadId: "thread-2" }, stored: { state } },
    { globals: { environmentId: "env-2" }, stored: { state } },
    {},
  ];
  const calls = {
    send: (ctx) =>
      methods.send.execute(
        methods.send.arguments.parse({ prompt: "Hi" }),
        ctx,
      ),
    attach: (ctx) => methods.attach.execute({ files: [{ path: "a" }] }, ctx),
    wait: (ctx) => methods.wait.execute(methods.wait.arguments.parse({}), ctx),
    read: (ctx) => methods.read.execute({}, ctx),
    configure: (ctx) => methods.configure.execute({}, ctx),
    interrupt: (ctx) => methods.interrupt.execute({}, ctx),
    forceStop: (ctx) => methods.forceStop.execute({ runId: "run-1" }, ctx),
    organize: (ctx) => methods.organize.execute({ action: "archive" }, ctx),
    handoff: (ctx) => methods.handoff.execute({}, ctx),
    answerPending: (ctx) => methods.answerPending.execute({}, ctx),
    queue: (ctx) => methods.queue.execute({ action: "list" }, ctx),
  } satisfies Record<
    string,
    (
      ctx: Parameters<
        typeof methods.read.execute
      >[1],
    ) => Promise<unknown>
  >;
  for (const [name, call] of Object.entries(calls)) {
    await t.step(name, async () => {
      for (const options of mismatches) {
        const { ctx, backend } = setup({}, options);
        await assertRejects(() => call(ctx), T3CodeError, "bound");
        assertEquals(backend.calls, []);
      }
    });
  }
});

Deno.test("send keeps the saved link when the reply has none", async () => {
  const { ctx, written } = setup({
    t3_thread_send: [{ threadId: "thread-1", runId: "run-1" }],
    ...followed,
  }, bound);
  const args = methods.send.arguments.parse({ prompt: "More." });
  await methods.send.execute(args, ctx);
  assertEquals(written().at(-1)!.data.link, launched.link);
});

Deno.test("wait forwards its conditions and reports the result run", async () => {
  const { ctx, backend, written } = setup({
    t3_thread_wait: [
      waited({ resultRun: { runId: "run-2", status: "completed" } }),
    ],
    t3_thread_read: [
      page(),
      page({}, [{ ...reply, runId: "run-2", text: "Final." }]),
    ],
  }, bound);
  const args = methods.wait.arguments.parse({
    untilDelegatedWorkSettled: true,
  });
  await methods.wait.execute(args, ctx);
  const [slice] = backend.argsOf("t3_thread_wait");
  assertEquals(slice.untilDelegatedWorkSettled, true);
  assertEquals(slice.runId, "run-1");
  const { data } = written()[0];
  assertEquals([data.runId, data.reply], ["run-2", "Final."]);
});

Deno.test("read stores a page and says when there is more", async () => {
  const { ctx, written } = setup({
    t3_thread_read: [{ ...page(), earlierPosition: 4 }],
  }, bound);
  await methods.read.execute({ limit: 1 }, ctx);
  const { data } = written()[0];
  assertEquals(data.truncated, true);
  resources.messages.schema.parse(data);
});

Deno.test("simple actions pass their arguments through", async (t) => {
  const cases = [
    ["interrupt", "t3_thread_interrupt", { reason: "Enough" }],
    ["forceStop", "t3_thread_force_stop", { runId: "run-1" }],
    ["organize", "t3_thread_organize", { action: "settle" }],
    ["queue", "t3_queue", { action: "cancel", queuedRunId: "run-2" }],
  ] as const;
  for (const [method, tool, args] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ [tool]: [{ ok: 1 }] }, bound);
      await methods[method].execute(args, ctx);
      assertEquals(backend.argsOf(tool), [{ threadId: "thread-1", ...args }]);
      assertEquals(written()[0].name, `action-${method}`);
      resources.action.schema.parse(written()[0].data);
    });
  }
});

Deno.test("configure reads the settings back after changing them", async () => {
  const { ctx, backend, written } = setup({
    t3_thread_configure: [{ sequence: 1 }, { runtimeMode: "auto" }],
  }, bound);
  const modelSelection = { instanceId: "codex", model: "m" };
  await methods.configure.execute({ modelSelection }, ctx);
  assertEquals(backend.calls.map(({ args }) => args), [
    { threadId: "thread-1", modelSelection },
    { threadId: "thread-1" },
  ]);
  assertEquals(written()[0].data.result, { runtimeMode: "auto" });
});

Deno.test("attach uploads the file's bytes, then sends it", async () => {
  const path = await Deno.makeTempFile({ suffix: ".png" });
  await Deno.writeTextFile(path, "pixels");
  const posts: [string, string][] = [];
  const { ctx, backend } = setup({
    t3_attachment_prepare_upload: [{
      attachmentId: "a-1",
      relativeUrl: "/api/attachments/upload/signed",
      uploadUrl: "https://elsewhere.example.com/ignored",
    }],
    t3_thread_send_attachments: [{ messageId: "m" }],
  }, {
    ...bound,
    fetch: async (url, init) => {
      posts.push([url, await new Response(init?.body).text()]);
      return new Response("");
    },
  });
  try {
    await methods.attach.execute({ files: [{ path, name: "x.png" }] }, ctx);
  } finally {
    await Deno.remove(path);
  }
  const upload = {
    type: "image",
    name: "x.png",
    mimeType: "image/png",
    sizeBytes: 6,
  };
  assertEquals(posts, [[
    "https://t3.example.com/api/attachments/upload/signed",
    "pixels",
  ]]);
  assertEquals(backend.calls.map(({ args }) => args), [
    { upload },
    { threadId: "thread-1", attachments: [{ ...upload, id: "a-1" }] },
  ]);
});

Deno.test("handoff moves only the thread that owns the token", async () => {
  const replies = (currentThreadId: string | null) => ({
    t3_thread_list: [{
      threads: [],
      currentThreadId,
      nextCursor: null,
      total: 0,
    }],
    t3_thread_handoff: [{ state: "proposed" }],
  });
  const args = { destinationEnvironmentId: "env-2" };
  const other = setup(replies(null), bound);
  await assertRejects(
    () => methods.handoff.execute(args, other.ctx),
    T3CodeError,
    "owns the token",
  );
  assertEquals(other.backend.argsOf("t3_thread_handoff"), []);

  const own = setup(replies("thread-1"), bound);
  await methods.handoff.execute(args, own.ctx);
  assertEquals(own.backend.argsOf("t3_thread_handoff"), [{
    environmentId: "env-2",
  }]);
});

Deno.test("answerPending reads the only question, or answers it", async () => {
  const replies = {
    t3_pending_request: [
      ({ action }: ToolCall["args"]) => {
        if (action === "list") return { requestIds: ["q-1"] };
        if (action === "read") {
          return { requestId: "q-1", questions: [{ id: "color" }] };
        }
        return { sequence: 1 };
      },
    ],
  };
  const { ctx, backend, written } = setup(replies, bound);
  await methods.answerPending.execute({}, ctx);
  await methods.answerPending.execute({ answers: { color: "red" } }, ctx);
  assertEquals(
    backend.calls.map(({ args }) => args.action),
    ["list", "read", "list", "respond"],
  );
  assertEquals(
    written().map(({ data }) => data.result),
    [
      { requestId: "q-1", questions: [{ id: "color" }], answered: false },
      { sequence: 1, requestId: "q-1", answered: true },
    ],
  );
});

Deno.test("answerPending never guesses between questions", async () => {
  const { ctx } = setup({
    t3_pending_request: [{ requestIds: ["q-1", "q-2"] }],
  }, bound);
  await assertRejects(
    () => methods.answerPending.execute({ answers: {} }, ctx),
    T3CodeError,
    "has 2 open questions",
  );
});
