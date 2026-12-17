// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import {
  AuthError,
  CloudflareAgentsError,
  CodeFailedError,
  IncompatibleAppError,
  RefusedError,
  StillRunningError,
  UnansweredError,
  UnavailableError,
  UnknownOperationError,
} from "./_lib/errors.ts";
import {
  appError,
  appReply,
  call,
  FakeApp,
  type Fault,
  Store,
  TOKEN,
} from "./_lib/test_support.ts";
import { behavior } from "./runner.ts";

const job = { name: "sum", prompt: "2+2?" };

/** Drops the connection halfway through a reply. */
const dropped: Fault = () =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        controller.error(new Error("dropped"));
      },
    }),
  );

Deno.test("run records the prompt before sending it, then the result", async () => {
  await using app = new FakeApp();
  const store = new Store();
  app.faults.push(() => {
    assertEquals(store.statuses("sum"), ["recorded"]);
    return undefined;
  });
  app.state = {
    status: "done",
    text: "4",
    model: "@cf/x/y",
    usage: { inputTokens: 10, outputTokens: 2, numTurns: 1 },
  };
  const { dataHandles } = await call.run(job, store.context({ url: app.url }));

  assertEquals(dataHandles.map(({ name }) => name), ["run-sum"]);
  assertEquals(store.statuses("sum"), ["recorded", "submitted", "done"]);
  const { operationId, updatedAt: _, ...result } = store.latest("run-sum")!;
  assertEquals(result, {
    output: "4",
    exitCode: 0,
    sessionId: operationId,
    usage: {
      inputTokens: 10,
      outputTokens: 2,
      numTurns: 1,
      model: "@cf/x/y",
    },
    name: "sum",
    status: "done",
    provider: "pi",
    model: "@cf/x/y",
  });
  assertEquals(app.calls[0], {
    method: "POST",
    path: `/v2/agents/pi-agent/${operationId}/operations`,
    token: `Bearer ${TOKEN}`,
    body: { operationId, prompt: "2+2?" },
  });
});

Deno.test("a prompt's model wins over the default model", async () => {
  await using app = new FakeApp();
  const ctx = new Store().context({ url: app.url, defaultModel: "a" });
  await call.submit({ prompt: "x" }, ctx);
  await call.submit({ prompt: "x", model: "b" }, ctx);
  assertEquals(app.calls.map(({ body }) => body?.model), ["a", "b"]);
});

Deno.test("submit returns at once and wait collects by name or the latest", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  await call.submit(job, ctx);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await call.submit({ name: "later", prompt: "3+3?" }, ctx);
  assertEquals(app.count("GET"), 0);

  const latest = await call.wait({}, store.context({ url: app.url }));
  assertEquals(latest.dataHandles[0].name, "run-later");
  const named = await call.wait({ name: "sum" }, ctx);
  assertEquals(named.dataHandles[0].name, "run-sum");
});

Deno.test("wait returns a recorded result again, without a new run", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  await call.run(job, ctx);
  const before = store.latest("run-sum");
  await call.wait({}, ctx);
  assertEquals(store.latest("run-sum"), before);
  assertEquals([app.count("POST"), app.prompts.size], [1, 1]);
});

Deno.test("wait fails when there is nothing to collect", async () => {
  await using app = new FakeApp();
  const ctx = new Store().context({ url: app.url });
  await assertRejects(() => call.wait({}, ctx), CloudflareAgentsError, "any");
  await assertRejects(
    () => call.wait({ name: "x" }, ctx),
    CloudflareAgentsError,
    '"x"',
  );
});

Deno.test("killed before sending, with the record kept: wait finishes it", async () => {
  await using app = new FakeApp();
  const store = new Store();
  // The old process stops inside its first write, before any request.
  const killed = store.context({ url: app.url });
  const write = killed.writeResource;
  killed.writeResource = async (...args) => {
    await write(...args);
    throw new Error("killed");
  };
  await assertRejects(() => call.run(job, killed), Error, "killed");
  assertEquals([app.calls.length, store.statuses("sum")], [0, ["recorded"]]);

  await call.wait({}, store.context({ url: app.url }));
  assertEquals(store.latest("run-sum")?.output, "4");
  assertEquals(app.prompts.size, 1);
});

/** Run `job` up to its nth request, then drop everything it stored. */
async function killAtRequest(nth: number, app: FakeApp, store: Store) {
  const rollBack = store.beforeKill();
  const stop = new AbortController();
  app.faults.push(
    ...Array(nth - 1).fill(() => undefined),
    () => {
      stop.abort(new Error("killed"));
      // The request itself never reached the app.
      return appError(503, "unavailable");
    },
  );
  await assertRejects(
    () => call.run(job, store.context({ url: app.url }, stop.signal)),
    Error,
    "killed",
  );
  rollBack();
}

Deno.test("killed before sending, with the record lost: running it again finishes it", async () => {
  await using app = new FakeApp();
  const store = new Store();
  await killAtRequest(1, app, store);
  const ctx = store.context({ url: app.url });
  await assertRejects(
    () => call.wait({ name: "sum" }, ctx),
    CloudflareAgentsError,
    "run it again with the same name",
  );
  await call.run(job, ctx);
  assertEquals(app.prompts.size, 1);
  assertEquals(app.calls[0].body, app.calls.at(-2)?.body);
});

Deno.test("killed after sending, with the record lost: wait finds it in the app", async () => {
  await using app = new FakeApp();
  const store = new Store();
  // An older result with the same name must not be mistaken for the new one.
  app.state = { status: "done", text: "old" };
  await call.run(job, store.context({ url: app.url }));
  await killAtRequest(2, app, store);
  assertEquals(store.latest("operation-sum")?.status, "done");

  app.state = { status: "done", text: "new" };
  await call.wait({ name: "sum" }, store.context({ url: app.url }));
  assertEquals(store.latest("run-sum")?.output, "new");
  assertEquals([app.count("POST"), app.prompts.size], [2, 2]);
});

Deno.test("killed after sending, with the record lost: run continues it", async () => {
  await using app = new FakeApp();
  const store = new Store();
  await killAtRequest(2, app, store);
  const ctx = store.context({ url: app.url });
  // Another prompt is refused, and the killed run can still be collected.
  await assertRejects(
    () => call.run({ ...job, prompt: "other" }, ctx),
    CloudflareAgentsError,
    "Collect it with wait",
  );
  assertEquals(store.latest("operation-sum")?.prompt, undefined);
  await call.run(job, ctx);
  assertEquals(store.latest("run-sum")?.output, "4");
  assertEquals([...app.prompts.values()], ["2+2?"]);
});

Deno.test("a run without a name can be continued by repeating it", async () => {
  await using app = new FakeApp();
  const ctx = new Store().context({ url: app.url });
  await call.submit({ prompt: "x" }, ctx);
  await call.run({ prompt: "x" }, ctx);
  assertEquals(app.prompts.size, 1);
  await call.run({ prompt: "x" }, ctx);
  await call.run({ prompt: "y" }, ctx);
  assertEquals(app.prompts.size, 3);
});

Deno.test("a lost receipt is sent again under the same id", async () => {
  await using app = new FakeApp();
  const store = new Store();
  app.faults.push((received) => {
    app.prompts.set(String(received.body?.operationId), received.body?.prompt);
    return dropped(received);
  });
  await call.run(job, store.context({ url: app.url }));
  assertEquals([app.count("POST"), app.prompts.size], [2, 1]);
});

Deno.test("an app that stays away leaves the prompt recorded", async () => {
  await using app = new FakeApp();
  const store = new Store();
  app.faults.push(...Array(5).fill(() => appError(503, "unavailable")));
  await assertRejects(
    () => call.submit(job, store.context({ url: app.url })),
    UnavailableError,
    "wait sends it again",
  );
  assertEquals([app.calls.length, store.statuses("sum")], [5, ["recorded"]]);
  await call.wait({}, store.context({ url: app.url }));
  assertEquals(store.latest("operation-sum")?.status, "done");
});

Deno.test("network errors and busy replies while polling are retried", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.faults.push(
    () => undefined,
    dropped,
    () => new Response("Bad gateway", { status: 502 }),
    () => new Response("Slow down", { status: 429 }),
  );
  await call.run(job, ctx);
  assertEquals(store.latest("run-sum")?.output, "4");
  assertEquals(ctx.logs.filter((log) => log.startsWith("Trying")).length, 3);
});

Deno.test("a wait that runs out of time can be resumed", async () => {
  await using app = new FakeApp();
  const store = new Store();
  app.state = { status: "running" };
  await assertRejects(
    () =>
      call.run({ ...job, waitTimeoutMs: 50 }, store.context({ url: app.url })),
    StillRunningError,
    "last seen running",
  );
  assertEquals(store.statuses("sum"), ["recorded", "submitted", "running"]);
  assertEquals(store.latest("run-sum"), undefined);

  app.state = { status: "done", text: "4" };
  await call.wait({ name: "sum" }, store.context({ url: app.url }));
  assertEquals(store.latest("run-sum")?.output, "4");
  assertEquals(app.prompts.size, 1);
});

Deno.test("an unanswered operation is recorded, then fails the method", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.state = {
    status: "unanswered",
    reason: "model_error",
    error: "Too many requests",
    capacityStop: true,
  };
  const failed = (error: Error) => {
    assert(error instanceof UnansweredError);
    assertStringIncludes(error.message, "(model_error). Too many requests");
  };
  failed(await assertRejects(() => call.run(job, ctx), Error));
  const { output, exitCode, reason, error, capacityStop, usage } = store
    .latest("run-sum")!;
  assertEquals(
    { output, exitCode, reason, error, capacityStop, usage },
    {
      output: "",
      exitCode: 1,
      reason: "model_error",
      error: "Too many requests",
      capacityStop: true,
      usage: undefined,
    },
  );
  failed(await assertRejects(() => call.wait({}, ctx), Error));

  // It has finished, so the same name starts over.
  app.state = { status: "done", text: "4" };
  await call.run(job, ctx);
  assertEquals([store.latest("run-sum")?.exitCode, app.prompts.size], [0, 2]);
});

Deno.test("cancelling stops the wait and leaves the operation alone", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const cancel = new AbortController();
  app.state = { status: "running" };
  app.faults.push(() => undefined, () => undefined, () => {
    cancel.abort(new Error("cancelled"));
    return undefined;
  });
  await assertRejects(
    () => call.run(job, store.context({ url: app.url }, cancel.signal)),
    Error,
    "cancelled",
  );
  assertEquals(app.calls.length, 3);
  assertEquals(store.latest("operation-sum")?.status, "running");
});

Deno.test("running an unfinished name again continues it", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  await call.submit(job, ctx);
  await assertRejects(
    () => call.run({ ...job, prompt: "other" }, ctx),
    CloudflareAgentsError,
    "use another name",
  );
  await assertRejects(
    () => call.submit({ ...job, model: "other" }, ctx),
    CloudflareAgentsError,
    "use another name",
  );
  await call.run(job, ctx);
  assertEquals(app.prompts.size, 1);
  await call.run(job, ctx);
  assertEquals(app.prompts.size, 2);
});

Deno.test("a wrong token fails at once and stays resumable", async () => {
  await using app = new FakeApp();
  const store = new Store();
  await assertRejects(
    () => call.run(job, store.context({ url: app.url, token: "x".repeat(16) })),
    AuthError,
    "401",
  );
  assertEquals([app.calls.length, store.statuses("sum")], [1, ["recorded"]]);
  await call.wait({}, store.context({ url: app.url }));
  assertEquals(app.prompts.size, 1);
});

Deno.test("an app without a token secret is not retried", async () => {
  await using app = new FakeApp();
  app.faults.push(() => appError(500, "token_not_configured"));
  await assertRejects(
    () => call.submit(job, new Store().context({ url: app.url })),
    AuthError,
  );
  assertEquals(app.calls.length, 1);
});

Deno.test("a refused prompt is marked and not sent again", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.faults.push(() => appError(400, "unknown_model", "Unknown model z."));
  await assertRejects(
    () => call.run({ ...job, model: "z" }, ctx),
    RefusedError,
    "Unknown model z.",
  );
  await assertRejects(
    () => call.wait({}, ctx),
    CloudflareAgentsError,
    "refused it (unknown_model)",
  );
  assertEquals(app.count("POST"), 1);
  await call.run(job, ctx);
});

Deno.test("an operation the app lost is never rerun silently", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  await call.submit(job, ctx);
  app.prompts.clear();
  await assertRejects(
    () => call.wait({}, ctx),
    UnknownOperationError,
    "no longer knows it",
  );
  assertEquals(store.latest("operation-sum")?.status, "lost");
  await assertRejects(() => call.wait({}, ctx), CloudflareAgentsError, "lost");
  assertEquals(app.count("POST"), 1);
});

Deno.test("a changed url never sends a prompt to a second app", async () => {
  await using first = new FakeApp();
  await using second = new FakeApp();
  const store = new Store();
  first.faults.push(() => appError(401, "unauthorized"));
  await assertRejects(() => call.run(job, store.context({ url: first.url })));
  const moved = store.context({ url: second.url });
  await assertRejects(
    () => call.wait({}, moved),
    CloudflareAgentsError,
    first.url,
  );
  assertEquals(second.calls.length, 0);

  await call.submit(job, store.context({ url: `${first.url}/` }));
  await assertRejects(
    () => call.wait({}, moved),
    UnknownOperationError,
    "Set url back",
  );
  await call.wait({}, store.context({ url: first.url }));
  assertEquals([first.prompts.size, second.prompts.size], [1, 0]);
});

Deno.test("an address that is not a compatible app fails at once", async (t) => {
  const id = { operationId: "other", session: "s" };
  const cases = {
    "another protocol": [
      () => appReply({ anything: true }, 200, 1),
      "speaks protocol 1",
    ],
    "the app of an older version": [
      () =>
        appReply(
          { error: { code: "route_not_found", message: "No such route." } },
          404,
          1,
        ),
      "speaks protocol 1",
    ],
    "no such app": [
      () => new Response("Not found", { status: 404 }),
      "no agent app",
    ],
    "not JSON": [() => new Response("<html>"), "not a valid"],
    "no protocol": [() => Response.json({ ok: true }), "not a valid"],
    "another shape": [() => appReply({ receipt: {} }), "not a valid"],
    "another operation": [
      () => appReply({ receipt: { ...id, accepted: true } }),
      "not a valid",
    ],
    "someone else's refusal": [
      () => new Response("Blocked", { status: 400 }),
      "not a valid",
    ],
    "a redirect": [
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://login.example.com" },
        }),
      "redirects",
    ],
    "too large": [
      () => new Response(new Uint8Array(8_388_609)),
      "more than 8388608",
    ],
  } satisfies Record<string, [() => Response, string]>;
  for (const [name, [reply, message]] of Object.entries(cases)) {
    await t.step(name, async () => {
      await using app = new FakeApp();
      const store = new Store();
      app.faults.push(reply);
      await assertRejects(
        () => call.run(job, store.context({ url: app.url })),
        IncompatibleAppError,
        message,
      );
      assertEquals(app.calls.length, 1);
      assertEquals(store.statuses("sum"), ["recorded"]);
    });
  }
});

Deno.test("a request that gets no answer times out and is retried", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const { promise, resolve } = Promise.withResolvers<Response>();
  app.faults.push(() => promise);
  await call.run(job, store.context({ url: app.url, timeoutMs: 1_000 }));
  resolve(new Response());
  assertEquals([app.count("POST"), app.prompts.size], [2, 1]);
});

Deno.test("the token never reaches data, logs, or errors", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  // Written as escapes, so only a check after parsing finds it.
  const escaped = [...TOKEN].map((char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  ).join("");
  app.faults.push(
    () => appError(503, "unavailable", `header was ${TOKEN}`),
    ({ body }) => {
      app.prompts.set(String(body?.operationId), body?.prompt);
      return new Response(
        `{"protocol":2,"receipt":{"operationId":"${body?.operationId}","session":"${escaped}","accepted":true}}`,
      );
    },
  );
  app.state = {
    status: "unanswered",
    reason: TOKEN,
    error: `Bearer ${TOKEN}\u001b[31m`,
  };
  const error = await assertRejects(() => call.run(job, ctx), UnansweredError);
  const seen = JSON.stringify([store.writes, ctx.logs, error.message]);
  assertStringIncludes(seen, "[redacted]");
  assert(!seen.includes(TOKEN));
});

const CODE_TOKEN = "code-token-0123456789";
const COMMIT = "a".repeat(40);
const REMOTE = "https://git.example.com/repo.git";
const codeJob = {
  ...job,
  codeRemote: REMOTE,
  codeToken: CODE_TOKEN,
  codeCommit: COMMIT,
};
const pushFailed = {
  status: "failed",
  text: "I changed it.",
  failure: { step: "push", reason: "failed", message: "It said no." },
};

/** Check that nothing a method left behind has the code's token. */
function assertNoCodeToken(store: Store, ...more: unknown[]) {
  assert(!JSON.stringify([store.writes, ...more]).includes(CODE_TOKEN));
}

Deno.test("a run on code sends it and records what came of it", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  const code = {
    remote: REMOTE,
    startCommit: COMMIT,
    branch: "b",
    changed: true,
    commit: "b".repeat(40),
    changedFiles: [{ path: "a.ts", change: "modified" }],
    changedFileCount: 1,
  };
  app.state = { status: "done", text: "4", code };
  await call.run(codeJob, ctx);

  const { operationId, code: recorded } = store.latest("operation-sum")!;
  const branch = `agent/${operationId}`;
  const sent = { remote: REMOTE, commit: COMMIT, branch };
  assertEquals(app.calls[0].body, {
    operationId,
    prompt: job.prompt,
    code: { ...sent, token: CODE_TOKEN },
  });
  assertEquals(recorded, sent);
  assertEquals(store.latest("run-sum")?.code, code);
  assertNoCodeToken(store, ctx.logs);

  await call.run({ ...codeJob, codeBranch: "mine" }, ctx);
  assertEquals(store.latest("operation-sum")?.code, {
    ...sent,
    branch: "mine",
  });
});

Deno.test("code needs a remote, a token, and a commit", async () => {
  await using app = new FakeApp();
  const ctx = new Store().context({ url: app.url });
  const { codeToken, codeCommit } = codeJob;
  for (
    const part of [{ codeToken }, { codeCommit, codeToken }, {
      codeBranch: "x",
    }]
  ) {
    await assertRejects(
      () => call.run({ ...job, ...part }, ctx),
      CloudflareAgentsError,
      "together",
    );
  }
  const { run } = behavior.methods;
  const accepts = (change: object) =>
    run.arguments.safeParse({ ...codeJob, ...change }).success;
  assert(accepts({}));
  assert(!accepts({ codeCommit: "abc1234" }));
  assert(!accepts({ codeRemote: "http://git.example.com/repo.git" }));
  assert(!accepts({ codeRemote: "https://me:secret@git.example.com/r.git" }));
  assert(!accepts({ codeToken: "two words" }));
  assertEquals(app.calls.length, 0);
});

Deno.test("a failed push keeps the answer, and wait lets it go on", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.state = pushFailed;
  app.afterRetry = { status: "done", text: "I changed it." };
  const failed = await assertRejects(
    () => call.run(codeJob, ctx),
    CodeFailedError,
    "(push_failed). It said no. The agent's answer is recorded.",
  );
  const { output, exitCode, status, reason } = store.latest("run-sum")!;
  assertEquals([output, exitCode, status, reason], [
    "I changed it.",
    1,
    "failed",
    "push_failed",
  ]);

  // Without a token it can only say so again.
  await assertRejects(() => call.wait({}, ctx), CodeFailedError);
  assertEquals(app.retries, []);
  await call.wait({ codeToken: CODE_TOKEN }, ctx);
  assertEquals(app.retries, [CODE_TOKEN]);
  assertEquals(store.latest("run-sum")?.status, "done");
  assertEquals(store.latest("operation-sum")?.status, "done");
  assertEquals([app.count("POST"), app.prompts.size], [2, 1]);
  assertNoCodeToken(store, ctx.logs, failed.message);
});

Deno.test("running a failed run again lets it go on too", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.state = pushFailed;
  await assertRejects(() => call.run(codeJob, ctx), CodeFailedError);
  await call.run({ ...codeJob, codeToken: "another-token" }, ctx);
  assertEquals([app.retries, app.prompts.size], [["another-token"], 1]);

  // It does not hold up a run of something else under the same name.
  app.state = pushFailed;
  await assertRejects(() => call.run(codeJob, ctx), CodeFailedError);
  app.state = { status: "done", text: "4" };
  await call.run({ ...codeJob, codeCommit: "c".repeat(40) }, ctx);
  assertEquals([app.retries.length, app.prompts.size], [1, 3]);
});

Deno.test("killed while it ran, and failed since: wait lets it go on", async () => {
  await using app = new FakeApp();
  const store = new Store();
  await killed(app, store, codeJob);
  app.state = {
    ...pushFailed,
    code: { remote: REMOTE, startCommit: COMMIT, branch: "b" },
  };
  await call.wait(
    { name: "sum", codeToken: CODE_TOKEN },
    store.context({ url: app.url }),
  );
  assertEquals([app.retries, app.prompts.size], [[CODE_TOKEN], 1]);
  assertEquals(store.latest("operation-sum")?.code, {
    remote: REMOTE,
    commit: COMMIT,
    branch: "b",
  });
});

Deno.test("code that was never sent needs its token again", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.faults.push(() => appError(401, "unauthorized"));
  await assertRejects(() => call.run(codeJob, ctx), AuthError);
  await assertRejects(
    () => call.wait({}, ctx),
    CloudflareAgentsError,
    "Give codeToken",
  );
  assertEquals(app.prompts.size, 0);
  await call.wait({ codeToken: CODE_TOKEN }, ctx);
  assertEquals(store.latest("run-sum")?.status, "done");
  assertNoCodeToken(store);
});

Deno.test("an unanswered run says where its changes are", async () => {
  await using app = new FakeApp();
  app.state = {
    status: "unanswered",
    reason: "turn_limit",
    code: { remote: REMOTE, startCommit: COMMIT, branch: "b", changed: true },
  };
  await assertRejects(
    () => call.run(codeJob, new Store().context({ url: app.url })),
    UnansweredError,
    "What it changed is on b.",
  );
});

Deno.test("a prompt can continue an earlier session", async () => {
  await using app = new FakeApp();
  const store = new Store();
  await call.run(job, store.context({ url: app.url }));
  const session = String(store.latest("run-sum")!.sessionId);
  const next = { name: "next", prompt: "and 3+3?", session };
  await killed(app, store, next);
  assertEquals(app.calls.at(-1)?.path.split("/")[4], session);

  const ctx = store.context({ url: app.url });
  await assertRejects(
    () => call.wait({ name: "next" }, ctx),
    CloudflareAgentsError,
    "give wait the same one",
  );
  await call.wait({ name: "next", session }, ctx);
  assertEquals(store.latest("run-next")?.sessionId, session);
  assertEquals(app.prompts.size, 2);
});

/** Send a prompt, then drop everything the process stored. */
async function killed(
  app: FakeApp,
  store: Store,
  prompt: Parameters<typeof call.submit>[0],
) {
  const rollBack = store.beforeKill();
  await call.submit(prompt, store.context({ url: app.url }));
  rollBack();
}

Deno.test("the code's token is taken out of what the app says", async () => {
  await using app = new FakeApp();
  const store = new Store();
  const ctx = store.context({ url: app.url });
  app.faults.push(() => appError(503, "unavailable", `sent ${CODE_TOKEN}`));
  app.state = {
    ...pushFailed,
    failure: { ...pushFailed.failure, message: `with ${CODE_TOKEN}` },
  };
  const error = await assertRejects(() => call.run(codeJob, ctx));
  assertStringIncludes((error as Error).message, "with [redacted]");
  assertNoCodeToken(store, ctx.logs, (error as Error).message);
});

Deno.test("only https and loopback addresses are accepted", () => {
  const accepts = (url: string) =>
    behavior.globalArguments.safeParse({ url, token: TOKEN }).success;
  for (
    const url of [
      "https://app.example.workers.dev",
      "http://localhost:8787",
      "http://127.0.0.1:8787/",
      "http://[::1]:8787",
    ]
  ) assert(accepts(url), url);
  for (
    const url of [
      "http://app.example.com",
      "http://localhost.example.com",
      "http://127.0.0.1.example.com",
      "http://0.0.0.0:8787",
      "http://10.0.0.1",
      "https://user:pass@app.example.com",
      "https://app.example.com?x=1",
      "ftp://localhost",
      "app.example.com",
    ]
  ) assert(!accepts(url), url);
});

Deno.test("arguments a method does not have are refused", async () => {
  const { submit } = behavior.methods;
  assert(
    !submit.arguments.safeParse({ prompt: "x", waitTimeoutMs: 1 }).success,
  );
  const ctx = new Store().context({ url: "http://127.0.0.1:1" });
  const args = submit.arguments.parse({ prompt: "x", url: "https://other" });
  await assertRejects(
    () => submit.execute(args, ctx),
    CloudflareAgentsError,
    '"url"',
  );
});
