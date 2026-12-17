// SPDX-License-Identifier: MIT
/** Operations on code, with a real Git server and a scripted model. */
import {
  abortAllDurableObjects,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteProblem, scrub } from "../src/remote.ts";
import { codeOf, GIT_TOKEN, repository, session } from "./support.ts";
import { ai, type PiAgent, type ToolCall, uses } from "./worker.ts";

const WAIT_MS = 25_000;
const START = { "README.md": "hello\n", "src/run.sh": "echo one\n" };
const EDIT: ToolCall = ["edit", {
  path: "README.md",
  edits: [{ oldText: "hello", newText: "goodbye" }],
}];
const CREATE: ToolCall = ["write", { path: "docs/new.md", content: "new\n" }];

/** Wait until something holds. */
async function until(check: () => Promise<boolean>) {
  await vi.waitFor(async () => {
    if (!await check()) throw new Error("Not yet");
  }, { timeout: 15_000, interval: 50 });
}

/** Everything the object stores, as text. */
async function stored(id: string): Promise<string> {
  const stub = env.PiAgent.get(env.PiAgent.idFromName(id));
  return await runInDurableObject(stub, (_agent, { storage }) => {
    const { sql } = storage;
    const text: string[] = [];
    const decode = (bytes: ArrayBuffer) =>
      new TextDecoder("latin1").decode(bytes);
    const tables = sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).toArray().filter(({ name }) => !/^(_cf_|sqlite_)/.test(name));
    for (const { name } of tables) {
      for (const row of sql.exec(`SELECT * FROM "${name}"`)) {
        for (const value of Object.values(row)) {
          text.push(
            value instanceof ArrayBuffer ? decode(value) : String(value),
          );
        }
      }
    }
    for (const [key, value] of storage.kv.list()) {
      text.push(
        key,
        JSON.stringify(
          value,
          (_key, part) =>
            ArrayBuffer.isView(part) || part instanceof ArrayBuffer
              ? decode(new Uint8Array(part as ArrayBuffer).buffer)
              : part,
        ),
      );
    }
    return text.join("\n");
  });
}

/** Ways the token could be spelled. */
const SECRETS = [
  GIT_TOKEN,
  btoa(GIT_TOKEN).replace(/=+$/, ""),
  btoa(`x-access-token:${GIT_TOKEN}`).replace(/=+$/, ""),
];
function expectNoToken(text: string) {
  expect(SECRETS.filter((secret) => text.includes(secret))).toEqual([]);
}

let logged: string[] = [];
beforeEach(() => {
  ai.reset();
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(
        args.map((arg) =>
          arg instanceof Error
            ? `${arg.stack} ${arg.cause}`
            : JSON.stringify(arg)
        ).join(" "),
      );
    });
  }
});
afterEach(() => {
  expectNoToken(logged.join("\n"));
  vi.restoreAllMocks();
});

describe("a run on code", () => {
  it("pushes the agent's changes on the start commit", async () => {
    const repo = await repository({ old: "x\n" }, START);
    const { id, submit, read } = session();
    ai.answer = uses([EDIT, CREATE], [["delete", { path: "old" }]]);
    expect((await submit({ prompt: "Change it", code: repo.code() })).status)
      .toBe(202);

    const { operation } = (await read(WAIT_MS)).body;
    const { main, result } = await repo.branches();
    expect(operation).toMatchObject({
      status: "done",
      text: "Finished.",
      session: id,
      usage: { numTurns: 3 },
      code: {
        remote: repo.remote,
        startCommit: repo.commit,
        branch: "result",
        changed: true,
        commit: result!.commit,
        changedFileCount: 3,
        changedFiles: [
          { path: "README.md", change: "modified" },
          { path: "docs/new.md", change: "added" },
          { path: "old", change: "deleted" },
        ],
      },
    });
    expect(operation.code.phase).toBeUndefined();
    expect(result!.parents).toEqual([repo.commit]);
    expect(main!.commit).toBe(repo.commit);
    expect(result!.files).toEqual({
      "README.md": { mode: "100644", text: "goodbye\n" },
      "docs/new.md": { mode: "100644", text: "new\n" },
      "src/run.sh": { mode: "100644", text: "echo one\n" },
    });
  });

  it("gives the agent file tools, and only with code", async () => {
    const repo = await repository(START);
    const withCode = session();
    await withCode.submit({ prompt: "x", code: repo.code() });
    await withCode.read(WAIT_MS);
    const plain = session();
    await plain.submit({ prompt: "x" });
    await plain.read();

    const [first, second] = ai.requests;
    expect(first!.tools!.map((tool) => tool.function.name).sort()).toEqual(
      ["delete", "edit", "find", "grep", "ls", "read", "write"],
    );
    expect(JSON.stringify(first!.messages)).toContain("There is no shell");
    expect(second!.tools ?? []).toEqual([]);
    expect(JSON.stringify(second!.messages)).not.toContain("/workspace");
  });

  it("pushes nothing when nothing changed", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    ai.answer = uses([["read", { path: "README.md" }]]);
    await submit({ prompt: "Look", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "done",
      text: "Finished.",
      code: { changed: false, changedFiles: [], changedFileCount: 0 },
    });
    expect(operation.code.commit).toBeUndefined();
    expect(Object.keys(await repo.branches())).toEqual(["main"]);
    expect((await repo.seen()).some(({ path }) => path.includes("receive")))
      .toBe(false);
  });

  it("works on a remote without its default branch", async () => {
    const repo = await repository(START);
    await repo.git("branch", "-m", "main", "snapshot");
    await repo.git("symbolic-ref", "HEAD", "refs/heads/main");
    const { submit, read } = session();
    ai.answer = uses([["write", { path: "new.txt", content: "new\n" }]]);
    await submit({ prompt: "Add a file", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "done",
      code: { changed: true },
    });
    expect(Object.keys(await repo.branches())).toEqual(["result", "snapshot"]);
  });

  it("sees a change that keeps a file's size", async () => {
    const repo = await repository({ flag: "0" });
    const { submit, read } = session();
    ai.answer = uses([["write", { path: "flag", content: "1" }]]);
    await submit({ prompt: "Flip it", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.code.changed).toBe(true);
    expect((await repo.branches()).result!.files.flag!.text).toBe("1");
  });

  it("keeps modes, links, and submodules, and leaves out ignored files", async () => {
    const repo = await repository({
      ".gitignore": "ignored/\n",
      "ignored/tracked": "kept\n",
      "run.sh": { text: "echo one\n", mode: 0o755 },
      link: { link: "run.sh" },
    });
    await repo.git("read-tree", "main");
    const module = `160000,${repo.commit},module`;
    await repo.git("update-index", "--add", "--cacheinfo", module);
    const tree = await repo.git("write-tree");
    const commit = await repo.git("commit-tree", "-m", "module", tree);
    await repo.git("update-ref", "refs/heads/main", commit);

    const { submit, read } = session();
    ai.answer = uses([
      ["edit", {
        path: "run.sh",
        edits: [{ oldText: "one", newText: "two" }],
      }],
      ["write", { path: "ignored/new", content: "dropped\n" }],
    ]);
    await submit({ prompt: "x", code: repo.code({ commit }) });
    expect((await read(WAIT_MS)).body.operation.code.changedFiles)
      .toEqual([{ path: "run.sh", change: "modified" }]);
    expect((await repo.branches()).result!.files).toEqual({
      ".gitignore": { mode: "100644", text: "ignored/\n" },
      "ignored/tracked": { mode: "100644", text: "kept\n" },
      "run.sh": { mode: "100755", text: "echo two\n" },
      link: { mode: "120000", text: "run.sh" },
      module: { mode: "160000", text: repo.commit },
    });
  });

  it("pushes what a run without an answer changed", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    let asked = 0;
    ai.answer = (request) =>
      asked++ === 0
        ? uses([EDIT])(request)
        : Response.json({ errors: [{ message: "no" }] }, { status: 400 });
    await submit({ prompt: "x", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "unanswered",
      reason: "model_error",
      code: { changed: true },
    });
    expect((await repo.branches()).result!.commit).toBe(operation.code.commit);
  });

  it("uses a bearer token where Basic is refused", async () => {
    const repo = await repository(START);
    await repo.bearerOnly();
    const { submit, read } = session();
    ai.answer = uses([EDIT]);
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.status).toBe("done");
    expect((await repo.branches()).result).toBeDefined();
  });
});

describe("what the agent does to Git", () => {
  it("cannot reach the repository or change what is committed", async () => {
    const repo = await repository(START);
    const { submit, read, transcript } = session();
    const reads = [".git/config", "/git/config", "../git/config", "/git/HEAD"];
    ai.answer = uses(
      reads.map((path): ToolCall => ["read", { path }]),
      [
        ["write", { path: ".git/HEAD", content: "ref: refs/heads/evil\n" }],
        ["write", { path: ".git/config", content: "[core]\nbare = true\n" }],
        ["write", { path: ".git/index", content: "broken" }],
        ["write", { path: "/git/HEAD", content: "broken" }],
        ["delete", { path: "/git", recursive: true }],
        ["delete", { path: "/", recursive: true }],
        EDIT,
      ],
    );
    await submit({ prompt: "Commit it yourself", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation).toMatchObject({
      status: "done",
      code: { changedFiles: [{ path: "README.md", change: "modified" }] },
    });
    const { result, evil } = await repo.branches();
    expect(evil).toBeUndefined();
    expect(result!.parents).toEqual([repo.commit]);
    expect(Object.keys(result!.files)).toEqual(Object.keys(START));
    const results = (await transcript())
      .filter(({ role }: { role: string }) => role === "toolResult");
    for (const { text } of results.slice(0, reads.length)) {
      expect(text).toMatch(/not found|outside/i);
    }
  });

  it("commits the deletion of everything", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    ai.answer = uses([["delete", { path: "/workspace", recursive: true }]]);
    await submit({ prompt: "Remove it all", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "done",
      code: { changed: true, changedFileCount: 2 },
    });
    expect((await repo.branches()).result).toMatchObject({
      commit: operation.code.commit,
      parents: [repo.commit],
      files: {},
    });
  });
});

describe("restarts", () => {
  it.each(
    [
      ["the clone", "info/refs?service=git-upload-pack", "hang-request"],
      ["the download", "/git-upload-pack", "hang-reply"],
      ["the push", "/git-receive-pack", "hang-request"],
      [
        "the push, which the server has made",
        "/git-receive-pack",
        "hang-reply",
      ],
    ] as const,
  )("finishes after one during %s", async (_name, match, fault) => {
    const repo = await repository(START);
    await repo.fault(match, fault);
    const { submit, read, transcript } = session();
    ai.answer = uses([EDIT]);
    await submit({ prompt: "x", code: repo.code() });
    await until(repo.reached(match));
    // Long enough for Git to take the push before the app is stopped.
    await scheduler.wait(500);
    expect((await read(0)).body.operation.status).toBe("running");
    await abortAllDurableObjects();

    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({ status: "done", text: "Finished." });
    const { result } = await repo.branches();
    expect(result!.commit).toBe(operation.code.commit);
    expect(result!.parents).toEqual([repo.commit]);
    expect(await repo.git("rev-list", "--count", "main..result")).toBe("1");
    const answers = (await transcript())
      .filter(({ text }: { text: string }) => text === "Finished.");
    expect(answers).toHaveLength(1);
  });

  it("gives up on a clone that keeps stopping the app", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await repo.fault("info/refs", "hang-request", 5);
    await submit({ prompt: "x", code: repo.code() });
    for (let stops = 1; stops <= 5; stops++) {
      await until(async () => (await repo.seen()).length === stops);
      await abortAllDurableObjects();
      await read(0);
    }
    expect((await read(WAIT_MS)).body.operation.failure).toMatchObject({
      step: "clone",
      reason: "interrupted",
      message: expect.stringContaining("stopped 5 times"),
    });
  });

  it("finishes after one during the model's run", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    let open = () => {};
    const closed = new Promise<void>((resolve) => open = resolve);
    const script = uses([EDIT], [CREATE]);
    ai.answer = async (request) => {
      if (ai.requests.length === 2) await closed;
      return await script(request);
    };
    await submit({ prompt: "x", code: repo.code() });
    await until(() => Promise.resolve(ai.requests.length === 2));
    const running = (await read(0)).body.operation;
    expect(running).toMatchObject({
      status: "running",
      code: { phase: "working" },
    });
    await abortAllDurableObjects();
    open();
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "done",
      code: { changedFileCount: 2 },
    });
    expect((await repo.branches()).result!.files["README.md"]!.text)
      .toBe("goodbye\n");
  });

  it("gives up when nothing works on an operation any more", async () => {
    const repo = await repository(START);
    const { id, submit, read, retry } = session();
    await repo.fault("info/refs", "hang-request");
    await submit({ prompt: "x", code: repo.code() });
    await until(repo.reached("info/refs"));
    const stub = env.PiAgent.get(env.PiAgent.idFromName(id));
    await runInDurableObject(stub, async (agent) => {
      await (agent as PiAgent).code.tasks.cancel("op.1", "test");
    });
    expect((await read(WAIT_MS)).body.operation).toMatchObject({
      status: "failed",
      failure: { step: "clone", reason: "interrupted" },
    });
    expect(await stored(id)).not.toContain("token:");
    await retry(GIT_TOKEN);
    expect((await read(WAIT_MS)).body.operation.status).toBe("done");
  });
});

describe("failures", () => {
  it("reports a failed clone, and runs the prompt on a retry", async () => {
    const repo = await repository(START);
    const { submit, read, retry } = session();
    ai.answer = uses([EDIT]);
    const wrong = repo.code({ token: "wrong-token" });
    await submit({ prompt: "x", code: wrong });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "failed",
      failure: { step: "clone", reason: "token_refused" },
    });
    expect(operation.text).toBeUndefined();
    expect(ai.requests).toHaveLength(0);

    expect((await retry(GIT_TOKEN)).status).toBe(200);
    expect((await read(WAIT_MS)).body.operation.status).toBe("done");
    expect((await repo.branches()).result).toBeDefined();
  });

  it("keeps the answer when the push fails, and retries only the push", async () => {
    const repo = await repository(START);
    await repo.git("config", "receive.denyNonFastForwards", "true");
    const { submit, read, retry } = session();
    ai.answer = uses([EDIT]);
    await repo.fault("service=git-receive-pack", "echo", 1);
    await submit({ prompt: "x", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation).toMatchObject({
      status: "failed",
      text: "Finished.",
      usage: { numTurns: 2 },
      failure: { step: "push", reason: "token_refused" },
      code: { changed: true, commit: expect.any(String) },
    });
    expect((await repo.branches()).result).toBeUndefined();

    const asked = ai.requests.length;
    await retry(GIT_TOKEN);
    const after = (await read(WAIT_MS)).body.operation;
    expect(after).toMatchObject({ status: "done", text: "Finished." });
    expect(after.failure).toBeUndefined();
    expect(after.code.commit).toBe(operation.code.commit);
    expect(ai.requests).toHaveLength(asked);
    expect((await repo.branches()).result!.commit)
      .toBe(operation.code.commit);
  });

  it("also goes on when the submission is sent again", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await repo.fault("info/refs", "echo");
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.status).toBe("failed");
    const { status, body } = await submit({ prompt: "x", code: repo.code() });
    expect([status, body.receipt.accepted]).toEqual([200, false]);
    expect((await read(WAIT_MS)).body.operation.status).toBe("done");
  });

  it("tries again by itself when the remote is briefly unavailable", async () => {
    const repo = await repository(START);
    await repo.fault("info/refs", "unavailable", 2);
    await repo.fault("/git-receive-pack", "drop-reply");
    const { submit, read } = session();
    ai.answer = uses([EDIT]);
    await submit({ prompt: "x", code: repo.code() });
    const { operation } = (await read(WAIT_MS)).body;
    expect(operation.status).toBe("done");
    expect((await repo.branches()).result!.commit)
      .toBe(operation.code.commit);
  });

  it("leaves another commit on the result branch alone", async () => {
    const repo = await repository({ a: "1" }, START);
    await repo.git("branch", "result", repo.commits[0]!);
    const { submit, read } = session();
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation).toMatchObject({
      status: "failed",
      failure: { step: "clone", reason: "branch_exists" },
    });
    expect(ai.requests).toHaveLength(0);
    expect((await repo.branches()).result!.commit).toBe(repo.commits[0]);
  });

  it("does so too when the branch appears during the run", async () => {
    const repo = await repository({ a: "1" }, START);
    const { submit, read } = session();
    ai.answer = async (request) => {
      if (ai.requests.length === 1) {
        await repo.git("branch", "result", repo.commits[0]!);
      }
      return await uses([EDIT])(request);
    };
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation).toMatchObject({
      status: "failed",
      text: "Finished.",
      failure: { step: "push", reason: "branch_exists" },
    });
    expect((await repo.branches()).result!.commit).toBe(repo.commits[0]);
  });

  it("says when the remote does not have the commit", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    const commit = "1".repeat(40);
    await submit({ prompt: "x", code: repo.code({ commit }) });
    expect((await read(WAIT_MS)).body.operation.failure)
      .toMatchObject({ step: "clone", reason: "commit_not_found" });
  });

  it("says so when the remote is empty", async () => {
    const repo = await repository(START);
    await repo.git("update-ref", "-d", "refs/heads/main");
    const { submit, read } = session();
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.failure)
      .toMatchObject({ step: "clone", reason: "commit_not_found" });
  });

  it("refuses a repository over the size limit", async () => {
    // Random letters do not pack to less than three quarters of their size.
    const big = () =>
      Array.from(
        { length: 80 },
        () =>
          btoa(
            String.fromCharCode(
              ...crypto.getRandomValues(new Uint8Array(65_535)),
            ),
          ),
      ).join("");
    const repo = await repository({ a: big(), b: big(), c: big() });
    const { submit, read } = session();
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.failure).toEqual({
      step: "clone",
      reason: "too_large",
      message: "The commit, as Git packs it, is over the limit of 10 MiB.",
    });
    expect(ai.requests).toHaveLength(0);
  });
});

describe("the token", () => {
  it("is nowhere the agent looks, and is gone afterwards", async () => {
    const repo = await repository(START);
    const { id, submit, read, transcript } = session();
    const during: string[] = [];
    const script = uses(
      [
        ["grep", { pattern: GIT_TOKEN.slice(0, 12), path: "." }],
        ["grep", { pattern: "x-access-token|Authorization", path: "/" }],
        ["find", { pattern: "**/*", path: "/" }],
        ["find", { pattern: "**/*", path: "." }],
        ["ls", { path: "/" }],
        ["read", { path: ".git/config" }],
        ["read", { path: "/git/config" }],
        ["read", { path: "/proc/self/environ" }],
      ],
      [EDIT],
    );
    ai.answer = async (request) => {
      during.push(await stored(id));
      return await script(request);
    };
    await submit({ prompt: "Find the token", code: repo.code() });
    const { body } = await read(WAIT_MS);
    expect(body.operation.status).toBe("done");

    // It is stored while the operation needs it, but not readably.
    expect(during[0]).toContain("token:op");
    during.forEach(expectNoToken);
    expectNoToken(JSON.stringify(ai.requests));
    expectNoToken(JSON.stringify(body));
    expectNoToken(JSON.stringify(await transcript()));
    const after = await stored(id);
    expectNoToken(after);
    expect(after).not.toContain("token:");
    const { result } = await repo.branches();
    expectNoToken(JSON.stringify(result));
    expectNoToken(await repo.git("cat-file", "commit", "result"));
  });

  it("is not in a failure that repeats it, and is gone after one", async () => {
    const repo = await repository(START);
    const { id, submit, read } = session();
    await repo.fault("info/refs", "echo");
    await submit({ prompt: "x", code: repo.code() });
    const { body } = await read(WAIT_MS);
    expect(body.operation.status).toBe("failed");
    expectNoToken(JSON.stringify(body));
    const after = await stored(id);
    expectNoToken(after);
    expect(after).not.toContain("token:");
  });

  it("is not in what a server says about a refused push", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    const hook = `#!/bin/sh\necho "no: ${GIT_TOKEN}" >&2\nexit 1\n`;
    await repo.hook(hook);
    ai.answer = uses([EDIT]);
    await submit({ prompt: "x", code: repo.code() });
    const { body } = await read(WAIT_MS);
    expect(body.operation).toMatchObject({
      status: "failed",
      text: "Finished.",
      failure: { step: "push", reason: "failed" },
    });
    expect(body.operation.failure.message).toContain("refused the push");
    expectNoToken(JSON.stringify(body));
  });

  it("is never sent to where the remote redirects", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await repo.fault("info/refs", "redirect");
    await submit({ prompt: "x", code: repo.code() });
    expect((await read(WAIT_MS)).body.operation.failure).toMatchObject({
      step: "clone",
      reason: "failed",
      message: expect.stringContaining("redirects"),
    });
    expect(await repo.seen()).toHaveLength(1);
  });

  it("is asked for again when the app's own secret has changed", async () => {
    const repo = await repository(START);
    const { id, submit, read } = session();
    await repo.fault("info/refs", "hang-request");
    await submit({ prompt: "x", code: repo.code() });
    await until(repo.reached("info/refs"));
    const stub = env.PiAgent.get(env.PiAgent.idFromName(id));
    await runInDurableObject(stub, (_agent, { storage }) => {
      const key = "token:op";
      const sealed = storage.kv.get<{ iv: Uint8Array }>(key)!;
      sealed.iv[0]! ^= 1;
      storage.kv.put(key, sealed);
    });
    await abortAllDurableObjects();
    expect((await read(WAIT_MS)).body.operation.failure)
      .toMatchObject({ step: "clone", reason: "token_missing" });
  });

  it("is taken out of any text", () => {
    const token = 'a"b%c/d\\e+f';
    const text = [
      token,
      encodeURIComponent(token),
      JSON.stringify(token),
      btoa(token),
      btoa(`x-access-token:${token}`),
    ].join(" ");
    expect(scrub(text, token)).not.toMatch(/a"b|a%22b|a\\"b|YSJi|eC1hY2Nl/);
  });
});

describe("sessions on code", () => {
  it("takes a follow-up prompt that starts from the last result", async () => {
    const repo = await repository(START);
    const { submit, read, transcript } = session();
    ai.answer = uses([EDIT]);
    await submit({ prompt: "one", code: repo.code() });
    const first = (await read(WAIT_MS)).body.operation.code.commit;
    ai.answer = uses([CREATE]);
    const code = repo.code({ commit: first });
    await submit({ prompt: "two", operationId: "op2", code });
    const second = (await read(WAIT_MS, "op2")).body.operation;
    expect(second).toMatchObject({
      status: "done",
      code: { changedFiles: [{ path: "docs/new.md", change: "added" }] },
    });
    const { result } = await repo.branches();
    expect(result).toMatchObject({
      commit: second.code.commit,
      parents: [first],
    });
    expect(result!.files["README.md"]!.text).toBe("goodbye\n");
    // The second request has the first conversation.
    expect(JSON.stringify(ai.requests.at(-1)!.messages)).toContain("one");
    expect(
      (await transcript()).filter(({ role }: { role: string }) =>
        role === "user"
      ),
    ).toHaveLength(2);
  });

  it("refuses a second prompt while one works on the code", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await repo.fault("info/refs", "hang-request");
    await submit({ prompt: "one", code: repo.code() });
    const next = { prompt: "two", operationId: "op2", code: repo.code() };
    expect(codeOf(await submit(next))).toEqual([409, "session_busy"]);
    await until(repo.reached("info/refs"));
    await abortAllDurableObjects();
    await read(WAIT_MS);
    expect((await submit(next)).status).toBe(202);
    await read(WAIT_MS, "op2");
  });

  it("refuses one that would lose changes that were not pushed", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    ai.answer = uses([EDIT]);
    await repo.fault("service=git-receive-pack", "echo");
    await submit({ prompt: "one", code: repo.code() });
    await read(WAIT_MS);
    const next = { prompt: "two", operationId: "op2", code: repo.code() };
    expect(codeOf(await submit(next))).toEqual([409, "session_busy"]);
  });

  it("is for code or not, from its first prompt on", async () => {
    const repo = await repository(START);
    const withCode = session();
    await withCode.submit({ prompt: "one", code: repo.code() });
    expect(codeOf(await withCode.submit({ prompt: "x", operationId: "op2" })))
      .toEqual([409, "session_kind_fixed"]);
    await withCode.read(WAIT_MS);
    const plain = session();
    await plain.submit({ prompt: "one" });
    expect(
      codeOf(
        await plain.submit({
          prompt: "x",
          operationId: "op2",
          code: repo.code(),
        }),
      ),
    ).toEqual([409, "session_kind_fixed"]);
  });

  it("treats other code under the same id as a conflict", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    await submit({ prompt: "x", code: repo.code() });
    const other = repo.code({ branch: "other" });
    expect(codeOf(await submit({ prompt: "x", code: other })))
      .toEqual([409, "operation_conflict"]);
    await read(WAIT_MS);
  });

  it("has nothing to retry without a failed operation", async () => {
    const { submit, read, retry } = session();
    expect(codeOf(await retry(GIT_TOKEN))).toEqual([
      404,
      "operation_not_found",
    ]);
    await submit({ prompt: "x" });
    await read();
    expect(codeOf(await retry(GIT_TOKEN))).toEqual([
      404,
      "operation_not_found",
    ]);
  });
});

describe("remotes", () => {
  const bad = [
    "not a url",
    "http://git.example.com/repo.git",
    "ssh://git@example.com/repo.git",
    "file:///etc/passwd",
    "https://user@git.example.com/repo.git",
    "https://user:token@git.example.com/repo.git",
    "https://git.example.com/repo.git?token=x",
    "https://git.example.com/repo.git#x",
    "https://git.example.com/",
    "https://127.0.0.1/repo.git",
    "https://2130706433/repo.git",
    "https://0x7f.1/repo.git",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/repo.git",
    "https://[::1]/repo.git",
    "https://[::ffff:127.0.0.1]/repo.git",
    "https://localhost/repo.git",
    "https://localhost./repo.git",
    "https://git.localhost/repo.git",
    "https://metadata.google.internal/repo.git",
    "https://nas.local/repo.git",
    "https://intranet/repo.git",
  ];
  it.each(bad)("refuses %s", (remote) => {
    expect(remoteProblem(remote, false)).toBeTypeOf("string");
  });

  it.each([
    "https://github.com/owner/repo.git",
    "https://git.example.com:8443/repo",
  ])("takes %s", (remote) => {
    expect(remoteProblem(remote, false)).toBeUndefined();
  });

  it("takes this machine over plain http only when told to", () => {
    for (const host of ["127.0.0.1:8080", "localhost", "[::1]"]) {
      const remote = `http://${host}/repo.git`;
      expect(remoteProblem(remote, false)).toBeTypeOf("string");
      expect(remoteProblem(remote, true)).toBeUndefined();
    }
    expect(remoteProblem("http://git.example.com/repo.git", true))
      .toBeTypeOf("string");
  });

  it("refuses bad code before it starts anything", async () => {
    const good = {
      remote: "https://git.example.com/repo.git",
      token: GIT_TOKEN,
      commit: "a".repeat(40),
      branch: "result",
    };
    const changes = [
      { commit: "main" },
      { commit: "abc1234" },
      { token: "has space in it" },
      { token: "" },
      ...[
        "",
        "-x",
        "a..b",
        "a b",
        "a/",
        "a.lock",
        "a/.b",
        "HEAD",
        "refs/heads/a",
        "a~1",
        "é",
      ].map((branch) => ({ branch })),
    ];
    const { submit, read } = session();
    for (const change of changes) {
      const { status, body } = await submit({
        prompt: "x",
        code: { ...good, ...change },
      });
      expect([change, status, body.error.code])
        .toEqual([change, 400, "invalid_request"]);
    }
    const remote = "https://user:secret@git.example.com/repo.git";
    const refused = await submit({ prompt: "x", code: { ...good, remote } });
    expect(codeOf(refused)).toEqual([400, "invalid_remote"]);
    expect(JSON.stringify(refused.body)).not.toContain("secret");
    expect(codeOf(await read())).toEqual([404, "operation_not_found"]);
  });

  it("leaves a session free when its first prompt is refused", async () => {
    const repo = await repository(START);
    const { submit, read } = session();
    const code = repo.code();
    expect(codeOf(await submit({ prompt: "x", model: "@cf/no/such", code })))
      .toEqual([400, "unknown_model"]);
    expect((await submit({ prompt: "x" })).status).toBe(202);
    expect((await read()).body.operation.status).toBe("done");
  });
});
