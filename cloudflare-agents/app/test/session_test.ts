// SPDX-License-Identifier: MIT
/** Looking at code, options of a prompt, stopping one, and deleting a session. */
import {
  abortAllDurableObjects,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARTIFACTS, codeOf, gate, repository, session } from "./support.ts";
import { ai, type ToolCall, uses } from "./worker.ts";

const WAIT_MS = 25_000;
const START = { "README.md": "hello\n" };
const WRITE: ToolCall = ["write", { path: "new.md", content: "new\n" }];

async function until(check: () => Promise<boolean> | boolean) {
  await vi.waitFor(async () => {
    if (!await check()) throw new Error("Not yet");
  }, { timeout: 15_000, interval: 50 });
}

/** Rows in all of an object's tables, and its stored values. */
async function storedCount(id: string): Promise<number> {
  const stub = env.PiAgent.get(env.PiAgent.idFromName(id));
  return await runInDurableObject(stub, (_agent, { storage }) => {
    const tables = storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).toArray().filter(({ name }) => /^(workspace|vfs|pi|entries)/i.test(name));
    const rows = tables.map(({ name }) =>
      storage.sql.exec(`SELECT count(*) AS n FROM "${name}"`).one().n as number
    );
    return rows.reduce((sum, n) => sum + n, [...storage.kv.list()].length);
  });
}

beforeEach(() => {
  ai.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("a session that only looks at code", () => {
  it("has tools that only read, and pushes nothing", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    ai.answer = uses([["read", { path: "README.md" }]], [WRITE]);
    const code = repo.code({ branch: undefined });
    expect((await submit({ prompt: "Look", code })).status).toBe(202);
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "done",
      text: "Finished.",
      code: { changed: false, changedFileCount: 0, startCommit: repo.commit },
    });
    expect(operation.code.branch).toBeUndefined();
    const tools = ai.requests[0]!.tools!.map((tool) => tool.function.name);
    expect(tools.sort()).toEqual(["find", "grep", "ls", "read"]);
    expect(JSON.stringify(ai.requests[0]!.messages)).not.toContain(
      "There is no shell",
    );
    const last = JSON.stringify(ai.requests.at(-1)!.messages);
    expect(last).toContain("hello");
    expect(last).not.toContain("new.md written");
    expect(Object.keys(await repo.branches())).toEqual(["main"]);
    const seen = await repo.seen();
    expect(seen.some(({ path }) => path.includes("receive"))).toBe(false);
    const minted = ARTIFACTS.tokens.filter(({ repo: each }) =>
      each === repo.repo
    );
    expect(minted.map(({ scope }) => scope)).toEqual(["read"]);
  });

  it("keeps to that", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await submit({ prompt: "Look", code: repo.code({ branch: undefined }) });
    await read(WAIT_MS);
    const next = { prompt: "Change it", operationId: "op2" };
    expect(codeOf(await submit({ ...next, code: repo.code() })))
      .toEqual([409, "session_kind_fixed"]);
    expect(codeOf(await submit(next))).toEqual([409, "session_kind_fixed"]);
  });
});

describe("options", () => {
  it("passes an effort on, and keeps it for the session", async () => {
    const { submit, read } = session();
    expect((await submit({ prompt: "x", effort: "high" })).status).toBe(202);
    expect((await read()).body.operation.status).toBe("done");
    const next = { prompt: "y", operationId: "op2" };
    expect(codeOf(await submit({ ...next, effort: "max" })))
      .toEqual([409, "session_effort_fixed"]);
    expect((await submit({ ...next, effort: "high" })).status).toBe(202);
  });

  it("refuses an effort that the model does not have", async () => {
    const { submit } = session();
    const model = "@cf/zai-org/glm-4.7-flash";
    const { status, body } = await submit({
      prompt: "x",
      model,
      effort: "max",
    });
    expect([status, body.error.code]).toEqual([400, "effort_not_supported"]);
    expect(body.error.message).toContain("low, medium, high");
    expect((await submit({ prompt: "x", model })).status).toBe(202);
  });

  it("takes the same prompt with another effort for another one", async () => {
    const { submit } = session();
    await submit({ prompt: "x", effort: "high" });
    expect(codeOf(await submit({ prompt: "x", effort: "low" })))
      .toEqual([409, "operation_conflict"]);
  });
});

describe("abort", () => {
  it("stops a prompt, and the next one runs", async () => {
    const { submit, read, abort } = session();
    const { open } = gate();
    await submit({ prompt: "one" });
    await until(() => ai.requests.length === 1);
    const { status, body } = await abort();
    expect(status).toBe(200);
    expect(body.operation).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
    open();
    ai.reset();
    await submit({ prompt: "two", operationId: "op2" });
    expect((await read(10_000, "op2")).body.operation)
      .toMatchObject({ status: "done", text: "4" });
    expect((await read(0)).body.operation.status).toBe("unanswered");
  });

  it("stops one that waits for its turn, and not the one before it", async () => {
    const { submit, read, abort } = session();
    const { open } = gate();
    await submit({ prompt: "one" });
    await submit({ prompt: "two", operationId: "op2" });
    expect((await abort("op2")).body.operation)
      .toMatchObject({ status: "unanswered", reason: "aborted" });
    open();
    expect((await read()).body.operation)
      .toMatchObject({ status: "done", text: "late" });
    expect(ai.requests).toHaveLength(1);
  });

  it("leaves a finished one as it is, and knows no other", async () => {
    const { submit, read, abort } = session();
    expect(codeOf(await abort())).toEqual([404, "operation_not_found"]);
    await submit({ prompt: "x" });
    await read();
    expect((await abort()).body.operation)
      .toMatchObject({ status: "done", text: "4" });
  });

  it("pushes nothing of what the agent did, and frees the session", async () => {
    const repo = await repository(START);
    const { submit, read, abort } = session();
    const { promise, resolve } = Promise.withResolvers<void>();
    const script = uses([WRITE]);
    ai.answer = async (request) => {
      if (ai.requests.length === 2) await promise;
      return await script(request);
    };
    await submit({ prompt: "x", code: repo.code() });
    await until(() => ai.requests.length === 2);
    await abort();
    const { operation } = (await read(WAIT_MS)).body;
    resolve();
    expect(operation).toMatchObject({
      status: "unanswered",
      reason: "aborted",
      code: { branch: "result" },
    });
    expect(operation.code.commit).toBeUndefined();
    expect(operation.failure).toBeUndefined();
    expect(Object.keys(await repo.branches())).toEqual(["main"]);

    await submit({ prompt: "y", operationId: "op2", code: repo.code() });
    expect((await read(WAIT_MS, "op2")).body.operation.status).toBe("done");
  });

  it("stops one that still clones, so the agent never runs", async () => {
    const repo = await repository(START);
    await repo.fault("/git-upload-pack", "hang-reply");
    const { submit, read, abort } = session();
    await submit({ prompt: "x", code: repo.code() });
    await until(repo.reached("/git-upload-pack"));
    await abort();
    await abortAllDurableObjects();
    expect((await read(WAIT_MS)).body.operation)
      .toMatchObject({ status: "unanswered", reason: "aborted" });
    expect(ai.requests).toEqual([]);
  });

  it("comes too late once the push is on its way", async () => {
    const repo = await repository(START);
    await repo.fault("/git-receive-pack", "hang-request");
    const { submit, read, abort } = session();
    ai.answer = uses([WRITE]);
    await submit({ prompt: "x", code: repo.code() });
    await until(repo.reached("/git-receive-pack"));
    await abort();
    await abortAllDurableObjects();
    expect((await read(WAIT_MS)).body.operation)
      .toMatchObject({ status: "done", code: { changed: true } });
    expect(Object.keys(await repo.branches())).toContain("result");
  });
});

describe("deleting a session", () => {
  it("leaves nothing of it, and can be repeated", async () => {
    const repo = await repository(START);
    const { id, submit, read, remove, transcript } = session();
    ai.answer = uses([WRITE]);
    await submit({ prompt: "x", code: repo.code() });
    await read(WAIT_MS);
    expect(await storedCount(id)).toBeGreaterThan(3);
    expect(await remove()).toEqual({
      status: 200,
      body: { protocol: 3, deleted: true },
    });
    await scheduler.wait(50);
    expect(codeOf(await read(0))).toEqual([404, "operation_not_found"]);
    expect(await transcript()).toEqual([]);
    expect((await remove()).status).toBe(200);
    await scheduler.wait(50);
    // Free for anything again, even for something without code.
    ai.reset();
    expect((await submit({ prompt: "new" })).status).toBe(202);
    expect((await read()).body.operation.text).toBe("4");
    expect(ai.requests[0]!.messages.filter(({ role }) => role === "user"))
      .toHaveLength(1);
  });

  it("is refused while a prompt runs", async () => {
    const { submit, read, remove } = session();
    const { open } = gate();
    await submit({ prompt: "x" });
    expect(codeOf(await remove())).toEqual([409, "session_busy"]);
    expect(codeOf(await remove("?discardChanges=true")))
      .toEqual([409, "session_busy"]);
    open();
    expect((await read()).body.operation.text).toBe("late");
  });

  it("is refused while there are changes that were not pushed", async () => {
    const repo = await repository(START);
    await repo.hook("echo no >&2; exit 1");
    const { submit, read, remove } = session();
    ai.answer = uses([WRITE]);
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.failure.step).toBe("push");
    expect(codeOf(await remove())).toEqual([409, "session_busy"]);
    expect((await remove("?discardChanges=true")).status).toBe(200);
  });
});
