// SPDX-License-Identifier: MIT
/**
 * The parts of Claude Code and Codex that need no container: their settings,
 * the way out to their model, and the packs of their code. `deno task
 * acceptance` runs the rest for real.
 */
import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContainerWorkspace } from "../src/container_workspace.ts";
import { egressOf, ModelEgress } from "../src/egress.ts";
import { fetchPack, pushPack } from "../src/packs.ts";
import { connectionOf, providersOf } from "../src/providers.ts";
import { CodeError, Remote } from "../src/remote.ts";
import { GIT_TOKEN, repository } from "./support.ts";

const START = { "README.md": "hello\n" };
const FILES = { "README.md": { mode: "100644", text: "hello\n" } };

afterEach(() => vi.restoreAllMocks());

const connect = (remote: string, maxBytes = 1_048_576) =>
  new Remote({
    remote,
    token: GIT_TOKEN,
    maxBytes,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });

const read = async (stream: ReadableStream<Uint8Array>) =>
  await new Response(stream).bytes();

/** What went wrong, as the code that runs the steps sees it. */
const problem = (work: Promise<unknown>) =>
  work.then(() => "nothing", (cause: unknown) => {
    expect(cause).toBeInstanceOf(CodeError);
    const { reason, message } = cause as CodeError;
    return `${reason}: ${message}`;
  });

describe("settings", () => {
  const on = {
    ...env,
    CONTAINER_PROVIDERS: "claude,codex",
    ClaudeAgent: env.PiAgent,
    CodexAgent: env.PiAgent,
    CLAUDE_MODEL: "claude",
    CODEX_MODEL: "gpt",
    ANTHROPIC_API_KEY: "key",
    OPENAI_API_KEY: "key",
  } satisfies Env;

  it("turns an agent on when all that it needs is there", () => {
    expect(Object.keys(providersOf(on))).toEqual(["pi", "claude", "codex"]);
    for (
      const missing of [
        { CONTAINER_PROVIDERS: "codex" },
        { ANTHROPIC_API_KEY: undefined },
        { ClaudeAgent: undefined },
        { CLAUDE_MODEL: undefined },
      ]
    ) {
      expect(Object.keys(providersOf({ ...on, ...missing })))
        .toEqual(["pi", "codex"]);
    }
  });

  it("takes an AI Gateway's token in place of a key", () => {
    const gateway = {
      ...on,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_BASE_URL: "https://gateway.example/anthropic",
      AI_GATEWAY_TOKEN: "gateway-token",
    };
    expect(connectionOf(gateway, "claude")).toEqual({
      defaultModel: "claude",
      connection: {
        baseUrl: "https://gateway.example/anthropic",
        headers: { "cf-aig-authorization": "Bearer gateway-token" },
      },
    });
    // The provider's own address would not know that token.
    expect(
      connectionOf({ ...gateway, ANTHROPIC_BASE_URL: undefined }, "claude"),
    )
      .toBeUndefined();
  });
});

describe("the way out of a container", () => {
  const routes = [{
    host: "anthropic.harness.internal",
    upstream: "https://api.example/",
    headers: { "x-api-key": "the-key" },
    strip: ["authorization"],
  }];
  const egress = () => {
    const ctx = Object.assign(createExecutionContext(), { props: { routes } });
    return new ModelEgress(ctx as never, env);
  };

  it("adds the key to the agent's own requests", async () => {
    const sent: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      sent.push(new Request(input as Request, init as RequestInit));
      return Promise.resolve(new Response("ok"));
    });
    const response = await egress().fetch(
      new Request("http://anthropic.harness.internal/v1/messages?beta=true", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(await response.text()).toBe("ok");
    expect(sent.map(({ url }) => url))
      .toEqual(["https://api.example/v1/messages?beta=true"]);
    expect(sent[0]!.headers.get("x-api-key")).toBe("the-key");
  });

  it.each([
    ["GET", "http://anthropic.harness.internal/v1/messages"],
    ["GET", "http://anthropic.harness.internal/v1/files"],
    ["POST", "http://anthropic.harness.internal/v1/messages/batches"],
    ["POST", "http://anthropic.harness.internal/v1/messages/../files"],
    ["POST", "http://anthropic.harness.internal//v1/messages"],
    ["POST", "http://other.harness.internal/v1/messages"],
    ["DELETE", "http://openai.harness.internal/responses"],
  ])("refuses %s %s", async (method, url) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const response = await egress().fetch(new Request(url, { method }));
    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("goes to this machine only where that is allowed", () => {
    const upstream = (address: string, allowLocal: boolean) => {
      let found;
      egressOf(({ props }) => {
        found = props.routes[0]!.upstream;
        return {} as Fetcher;
      }, allowLocal)({
        props: { routes: [{ ...routes[0]!, upstream: address }] },
      });
      return found;
    };
    expect(upstream("https://127.0.0.1:1/", true)).toBe("http://127.0.0.1:1/");
    expect(upstream("https://127.0.0.1:1/", false))
      .toBe("https://127.0.0.1:1/");
    expect(upstream("https://localhost.example/", true))
      .toBe("https://localhost.example/");
  });
});

describe("packs", () => {
  it("move a commit from one repository to another", async () => {
    const from = await repository(START);
    const to = await repository({ other: "x\n" });
    const pack = await read(await fetchPack(connect(from.remote), from.commit));
    expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe("PACK");
    const push = (branch: string, expected?: string) =>
      pushPack(connect(to.remote), {
        branch,
        from: expected,
        commit: from.commit,
        pack: new Blob([pack]).stream(),
        size: pack.length,
      });
    await push("copy");
    const { copy } = await to.branches();
    expect(copy).toMatchObject({ commit: from.commit, files: FILES });

    // The branch is not where this push thinks it is.
    expect(await problem(push("main", from.commit)))
      .toMatch(/^failed: The remote refused the push/);
    expect((await to.branches()).main!.commit).toBe(to.commit);

    await to.hook("echo no >&2; exit 1");
    expect(await problem(push("third")))
      .toMatch(/^failed: The remote refused the push/);
  });

  it("say when the remote does not have the commit", async () => {
    const { remote } = await repository(START);
    expect(await problem(fetchPack(connect(remote), "1".repeat(40))))
      .toMatch(/^commit_not_found/);
  });

  it("stop at the size limit", async () => {
    const noise = crypto.getRandomValues(new Uint8Array(60_000)).toBase64();
    const repo = await repository({ noise });
    const remote = connect(repo.remote, 10_000);
    await fetchPack(remote, repo.commit).then(read).catch(() => {});
    expect(remote.problem?.reason).toBe("too_large");
  });

  it("fail when the answer ends early or is not Git's", async () => {
    const repo = await repository(START);
    const remote = connect(repo.remote);
    const { capabilities } = await remote.advertised();
    expect(capabilities.has("shallow")).toBe(true);
    for (const body of ["", "0008NAK\n", "<html>", "0008NAK\n0100\x01PACK"]) {
      vi.spyOn(remote, "post").mockResolvedValue(new Blob([body]).stream());
      const work = fetchPack(remote, repo.commit).then(read);
      expect(await problem(work)).toContain("ended early");
    }
  });

  it("repeat what a server says only without the token", async () => {
    const repo = await repository(START);
    const remote = connect(repo.remote);
    const said = `\x03no ${GIT_TOKEN}`;
    const size = (said.length + 4).toString(16).padStart(4, "0");
    vi.spyOn(remote, "post").mockResolvedValue(
      new Blob([`0008NAK\n${size}${said}`]).stream(),
    );
    const message = await problem(fetchPack(remote, repo.commit).then(read));
    expect(message).toContain("no [redacted]");
  });
});

type Answers = Partial<
  Record<string, { out?: string; code?: number; err?: string }>
>;

/** A container whose programs answer with these texts. */
function fakeContainer(answers: Answers) {
  const runs: { args: string[]; stdin: string }[] = [];
  let running = true;
  const container = {
    get running(): boolean {
      return running;
    },
    images: {},
    start: vi.fn(),
    monitor: vi.fn(() => Promise.resolve()),
    destroy: vi.fn(() => {
      running = false;
      return Promise.resolve();
    }),
    signal: vi.fn(),
    getTcpPort: vi.fn(() => {
      throw new Error("A fake container has no port.");
    }),
    setInactivityTimeout: vi.fn(() => Promise.resolve()),
    interceptOutboundHttp: vi.fn(() => Promise.resolve()),
    interceptAllOutboundHttp: vi.fn(() => Promise.resolve()),
    interceptOutboundHttps: vi.fn(() => Promise.resolve()),
    snapshotContainer: vi.fn(() => {
      throw new Error("A fake container has no snapshot.");
    }),
    exec: async (
      args: string[],
      { stdin }: { stdin?: ReadableStream } = {},
    ) => {
      const name = args[0] === "node" ? args[2]! : args[0]!;
      runs.push({
        args: args.slice(args[0] === "node" ? 3 : 1),
        stdin: stdin ? await new Response(stdin).text() : "",
      });
      const { out = "{}", code = 0, err = "" } = answers[name] ?? {};
      return {
        stdin: null,
        stdout: new Blob([out]).stream(),
        stderr: null,
        pid: 0,
        isPty: false,
        exitCode: Promise.resolve(code),
        output: () =>
          Promise.resolve({
            stdout: new TextEncoder().encode(out).buffer,
            stderr: new TextEncoder().encode(err).buffer,
            exitCode: code,
          }),
        kill: () => {},
        resize: () => {},
      };
    },
    inspect: vi.fn(() => Promise.resolve(null)),
  } satisfies Container;
  return { container, runs };
}

describe("code in a container", () => {
  const target = {
    operationId: "op",
    startCommit: "2".repeat(40),
    branch: "result",
  };
  const staged = {
    tree: "3".repeat(40),
    files: [
      { status: "T", path: "link" },
      { status: "A", path: "new" },
      { status: "D", path: "old" },
    ],
    count: 3,
  };

  /** Run a test with the storage of an object of its own. */
  async function withWorkspace(
    answers: Answers,
    test: (
      workspace: ContainerWorkspace,
      fake: ReturnType<typeof fakeContainer> & {
        kv: DurableObjectStorage["kv"];
        start: () => Promise<void>;
      },
    ) => Promise<void>,
  ) {
    const stub = env.PiAgent.get(env.PiAgent.newUniqueId());
    await runInDurableObject(stub, async (_agent, { storage: { kv } }) => {
      const fake = fakeContainer(answers);
      const start = vi.fn(() => Promise.resolve());
      const workspace = new ContainerWorkspace({
        container: fake.container,
        kv,
        start,
      });
      await test(workspace, { ...fake, kv, start });
    });
  }

  it("commits on the start commit only, and pushes from storage", async () => {
    const repo = await repository(START);
    const pack = `PACK${"x".repeat(2_500_000)}`;
    await withWorkspace({
      stage: { out: JSON.stringify(staged) },
      pack: { out: JSON.stringify({ size: pack.length }) },
      cat: { out: pack },
    }, async (workspace, { container, runs, kv, start }) => {
      const result = await workspace.commit(target, "Agent run op");
      expect(start).toHaveBeenCalled();
      expect(result).toMatchObject({
        changed: true,
        changedFileCount: 3,
        changedFiles: [
          { path: "link", change: "modified" },
          { path: "new", change: "added" },
          { path: "old", change: "deleted" },
        ],
      });
      const text = runs.find(({ args }) => args[2] === result.commit)!.stdin;
      expect(text.split("\n").slice(0, 2)).toEqual([
        `tree ${staged.tree}`,
        `parent ${target.startCommit}`,
      ]);
      expect(text.match(/^parent /gm)).toHaveLength(1);

      await workspace.release();
      expect(container.destroy).toHaveBeenCalledOnce();
      const remote = connect(repo.remote);
      const sent = vi.spyOn(remote, "post").mockImplementation(
        async (_service, body) => {
          const text = await new Response(body).text();
          expect(text).toContain(
            `${"0".repeat(40)} ${result.commit} refs/heads/result\0`,
          );
          expect(text.endsWith(pack)).toBe(true);
          return new Blob([
            "000eunpack ok\n0019ok refs/heads/result\n0000",
          ]).stream();
        },
      );
      await workspace.push(remote, target, result.commit!);
      expect(sent).toHaveBeenCalledOnce();
      await workspace.clear();
      expect([...kv.list({ prefix: "pack:" })]).toEqual([]);
    });
  });

  it("makes no commit when nothing changed, or for a review", async () => {
    await withWorkspace({
      stage: { out: JSON.stringify({ ...staged, files: [], count: 0 }) },
    }, async (workspace, { runs }) => {
      const unchanged = { changed: false, changedFileCount: 0 };
      expect(await workspace.commit(target, "x")).toMatchObject(unchanged);
      expect(await workspace.commit({ ...target, branch: undefined }, "x"))
        .toMatchObject(unchanged);
      expect(runs.map(({ args }) => args[0])).toEqual(["op", "op"]);
    });
  });

  it("says when the container was lost with the work in it", async () => {
    await withWorkspace({
      stage: { out: '{"problem":"workspace_lost"}', code: 1 },
      verify: { out: '{"problem":"workspace_lost"}', code: 1 },
    }, async (workspace) => {
      expect(await problem(workspace.commit(target, "x")))
        .toMatch(/^workspace_lost/);
      const review = { ...target, branch: undefined };
      expect(await problem(workspace.commit(review, "x")))
        .toMatch(/^workspace_lost/);
    });
  });

  it("refuses changes over the limit", async () => {
    await withWorkspace({
      stage: { out: JSON.stringify(staged) },
      pack: { out: JSON.stringify({ size: 100 * 1_048_576 + 1 }) },
    }, async (workspace) => {
      expect(await problem(workspace.commit(target, "x")))
        .toBe(
          "too_large: The agent's changes take 101 MiB as Git packs them, and the limit is 100 MiB.",
        );
    });
  });

  it("does not trust what the container says", async () => {
    for (
      const answers of [
        { stage: { out: '{"tree":"../../x","files":[],"count":0}' } },
        { stage: { out: "not JSON" } },
        { stage: { code: 1, err: "out of disk" } },
        {
          stage: { out: JSON.stringify(staged) },
          pack: { out: '{"size":10}' },
          cat: { out: "too short" },
        },
        {
          stage: { out: JSON.stringify(staged) },
          pack: { out: '{"size":4}' },
          cat: { out: "far too long" },
        },
      ]
    ) {
      await withWorkspace(answers, async (workspace) => {
        await expect(workspace.commit(target, "x")).rejects.toThrow();
      });
    }
  });
});
