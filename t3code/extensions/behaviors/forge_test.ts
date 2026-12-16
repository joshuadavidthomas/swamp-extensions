// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./forge.ts";

const { methods, resources } = behavior;
const url = "https://github.com/acme/billing/pull/42";
const pr = {
  host: "github.com",
  repository: "acme/billing",
  number: 42,
  url,
};
const numbers = [{ host: pr.host, repository: pr.repository, numbers: [42] }];
const watch = { ...pr, watching: true, wasWatching: false, next: "Stop." };
const guide = {
  ...pr,
  guide: { headSha: "a", stops: [] },
  run: null,
  currentHeadSha: "b",
  stale: true,
};
const listed = {
  ...pr,
  source: "agent",
  watching: false,
  state: "open",
  title: "Fix totals",
  headBranch: "fix",
  baseBranch: "main",
  isDraft: false,
  stack: null,
};

Deno.test("each method stores what its tool returns", async (t) => {
  const target = { threadId: "t-1", prUrl: url };
  const cases = [
    ["linkPr", "link_pull_request", "link", target, {
      ...pr,
      alreadyLinked: false,
    }],
    ["unlinkPr", "unlink_pull_request", "link", target, {
      ...pr,
      url: undefined,
      wasLinked: true,
    }],
    [
      "linkPrs",
      "link_pull_requests",
      "links",
      { threadId: "t-1", urls: [url] },
      {
        linked: numbers,
        alreadyLinked: [],
        linkedCount: 1,
      },
    ],
    [
      "unlinkPrs",
      "unlink_pull_requests",
      "unlinks",
      { threadId: "t-1", states: ["merged"] },
      {
        unlinked: [{ ...numbers[0], state: "merged" }],
        unlinkedCount: 1,
        remaining: 0,
      },
    ],
    [
      "listThreadPrs",
      "list_thread_pull_requests",
      "pullRequests",
      { threadId: "t-1" },
      {
        pullRequests: [listed],
        chains: [{ kind: "native", numbers: [42] }],
        nextCursor: null,
      },
    ],
    ["watchPr", "watch_pull_request", "watch", {
      ...target,
      until: "merged",
    }, watch],
    ["unwatchPr", "unwatch_pull_request", "watch", target, {
      ...watch,
      watching: false,
    }],
    ["readPrGuide", "read_pull_request_guide", "guide", { prUrl: url }, guide],
  ] as const;
  for (const [method, tool, spec, args, reply] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ [tool]: [reply] });
      // deno-lint-ignore no-explicit-any
      const { arguments: schema, execute } = methods[method] as any;
      await execute(schema.parse(args), ctx);
      const { prUrl: _sentAsUrl, ...rest } = { prUrl: undefined, ...args };
      const sent = "prUrl" in args ? { ...rest, url } : rest;
      assertEquals(backend.calls, [{ tool, args: sent }]);
      const [{ specName, data }] = written();
      assertEquals(specName, spec);
      resources[spec].schema.parse(data);
    });
  }
});

Deno.test("link records say whether anything changed", async () => {
  const { ctx, written } = setup({
    link_pull_request: [{ ...pr, alreadyLinked: true }],
    unlink_pull_request: [{ ...pr, wasLinked: true }],
  });
  const args = { threadId: "t-1", number: 42 };
  await methods.linkPr.execute(args, ctx);
  await methods.unlinkPr.execute(args, ctx);
  const [linked, unlinked] = written();
  assertEquals(linked.name, unlinked.name);
  assertEquals([linked.data.linked, linked.data.changed], [true, false]);
  assertEquals([unlinked.data.linked, unlinked.data.changed], [false, true]);
});

Deno.test("a pull request must be named before any call", async () => {
  const { ctx, backend } = setup({});
  const partial = { repository: "acme/billing", number: 42 };
  const calls: [call: () => Promise<unknown>, message: string][] = [
    [() => methods.linkPr.execute({ threadId: "t-1" }, ctx), "Set prUrl, or"],
    [
      () => methods.watchPr.execute({ threadId: "t-1", host: "x" }, ctx),
      "Set prUrl, or",
    ],
    [() => methods.readPrGuide.execute(partial, ctx), "by prUrl, or"],
    [
      () => methods.writePrGuides.execute({ pullRequests: [partial] }, ctx),
      "by url, or",
    ],
  ];
  for (const [call, message] of calls) {
    await assertRejects(call, T3CodeError, message);
  }
  assertEquals(backend.calls, []);
});

Deno.test("the server's address is never sent as a pull request's", async (t) => {
  // Swamp merges global arguments into a method's before validating them.
  const globals = { url: "https://t3.example.com/mcp", token: "test-token" };
  const named = { host: pr.host, repository: pr.repository, number: 42 };
  const onThread = { threadId: "t-1", ...named };
  const cases = [
    ["linkPr", "link_pull_request", onThread, { ...pr, alreadyLinked: false }],
    ["unlinkPr", "unlink_pull_request", onThread, { ...pr, wasLinked: true }],
    ["watchPr", "watch_pull_request", onThread, watch],
    ["unwatchPr", "unwatch_pull_request", onThread, watch],
    ["readPrGuide", "read_pull_request_guide", named, guide],
  ] as const;
  for (const [method, tool, args, reply] of cases) {
    await t.step(method, async () => {
      const { ctx, backend } = setup({ [tool]: [reply] }, { globals });
      // deno-lint-ignore no-explicit-any
      const { arguments: schema, execute } = methods[method] as any;
      await execute(schema.parse({ ...globals, ...args }), ctx);
      const {
        host: _host,
        repository: _repository,
        number: _number,
        ...unnamed
      } = args;
      await assertRejects(
        async () =>
          await execute(schema.parse({ ...globals, ...unnamed }), ctx),
        T3CodeError,
        "prUrl, or",
      );
      // A step still passing the old url is refused, not run without it.
      const stale = schema.parse({ ...globals, ...args, url });
      await assertRejects(
        async () => await execute(stale, ctx),
        T3CodeError,
        'Unrecognized arguments: "url"',
      );
      assertEquals(backend.calls, [{ tool, args }]);
    });
  }
});

Deno.test("links T3 Code could not make fail after the rest are stored", async () => {
  const { ctx, written } = setup({
    link_pull_requests: [{
      linked: numbers,
      alreadyLinked: [],
      linkedCount: 1,
      invalidUrls: ["https://user:secret@example.com/bad?token=xyz#frag"],
    }],
  });
  const error = await assertRejects(
    () =>
      methods.linkPrs.execute(
        methods.linkPrs.arguments.parse({
          threadId: "t-1",
          urls: [url, "https://user:secret@example.com/bad?token=xyz#frag"],
        }),
        ctx,
      ),
    T3CodeError,
    "https://example.com/bad",
  );
  assertEquals(error.message.includes("secret"), false);
  assertEquals(error.message.includes("xyz"), false);
  const stored = resources.links.schema.parse(written()[0].data);
  assertEquals(stored.invalidUrls, ["https://example.com/bad"]);
});

Deno.test("writePrGuides fails when a guide does not start", async () => {
  const run = { ...pr, outcome: "started", detail: null };
  const failed = { ...pr, outcome: "failed", detail: "Guides are off." };
  const { ctx, backend, written } = setup({
    write_pull_request_guides: [{ guides: [run] }, { guides: [run, failed] }],
  });
  const args = { pullRequests: [{ url }] };
  await methods.writePrGuides.execute(args, ctx);
  assertEquals(backend.calls[0].args, args);
  await assertRejects(
    () => methods.writePrGuides.execute(args, ctx),
    T3CodeError,
    "1 of 2 guides did not start",
  );
  for (const { data } of written()) resources.guideRuns.schema.parse(data);
});
