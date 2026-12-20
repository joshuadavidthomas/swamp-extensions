// SPDX-License-Identifier: MIT
import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";
import app from "../src/index.ts";
import type { LaunchState } from "../src/protocol.ts";
import { container } from "./worker.ts";

const TOKEN = "test-token-0123456789-0123456789-0123";
const WORKER_TOKEN = "enrollment.canary-0123456789abcdef";
const SERVER_TOKEN = "server.canary-0123456789abcdef";
const HEADERS = "CF-Access-Client-Secret: canary-header";
const SPEC = {
  name: "nightly",
  serveUrl: "wss://swamp.example.com",
  instance: "standard-1",
  maxDispatches: 3,
  idleTimeoutMs: 300_000,
  lifetimeMs: 3_600_000,
};

interface Call {
  token?: string | null;
  /** Sent as JSON, or as it is when it is text already. */
  body?: object | string;
  env?: Partial<Env>;
}

type BodyValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | BodyValue[]
  | { [key: string]: BodyValue };

const BodyValueSchema: z.ZodType<BodyValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.undefined(),
    z.array(BodyValueSchema),
    z.record(z.string(), BodyValueSchema),
  ])
);

const EncodedBodySchema = z.union([
  z.string(),
  z.record(z.string(), BodyValueSchema).transform((body) =>
    JSON.stringify(body)
  ),
]);

const encode = (body: Call["body"]): string | undefined =>
  body === undefined ? undefined : EncodedBodySchema.parse(body);

type LaunchChange = { [key: string]: BodyValue };

async function call(method: string, path: string, options: Call = {}) {
  const { token = TOKEN, body } = options;
  const headers = new Headers();
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  const request = new Request<unknown, IncomingRequestCfProperties>(
    `https://app.example${path}`,
    { method, headers, body: encode(body) },
  );
  const response = await app.fetch(request, { ...env, ...options.env });
  // deno-lint-ignore no-explicit-any
  return { status: response.status, body: await response.json<any>() };
}

const codeOf = ({ status, body }: Awaited<ReturnType<typeof call>>) => [
  status,
  body.error?.code,
];

let count = 0;
/** A launch no other test uses. */
function launch(size = 1, spec: Partial<typeof SPEC> = {}) {
  const id = `l${++count}`;
  const ids = Array.from({ length: size }, (_, index) => `${id}-${index + 1}`);
  const body = {
    spec: { ...SPEC, ...spec },
    workers: ids.map((id) => ({
      id,
      workerToken: WORKER_TOKEN,
      serverToken: SERVER_TOKEN,
    })),
    serveHeaders: HEADERS,
  };
  const path = `/v1/launches/${id}`;
  return {
    id,
    ids,
    body,
    start: (change: LaunchChange = {}) =>
      call("PUT", path, { body: { ...body, ...change } }),
    read: async (): Promise<LaunchState> =>
      (await call("GET", path)).body.launch,
    stop: (graceMs = 0) => call("DELETE", `${path}?graceMs=${graceMs}`),
    worker: () => env.WorkerContainer.getByName(ids[0]!),
    /** End the first container, as Cloudflare would. */
    exit: (code: number | undefined) =>
      runInDurableObject(
        env.WorkerContainer.getByName(ids[0]!),
        () => container(ids[0]!).exit(code),
      ),
  };
}

/** The limit is shared, so no test may leave a container behind. */
afterEach(async () => {
  vi.useRealTimers();
  const { body } = await call("GET", "/v1/launches");
  for (const { id } of body.launches) {
    await call("DELETE", `/v1/launches/${id}`);
  }
  expect((await call("GET", "/v1/info")).body.activeWorkers).toBe(0);
});

test("every route refuses a request without the token", async () => {
  for (
    const [method, path] of [
      ["GET", "/v1/info"],
      ["GET", "/v1/launches"],
      ["PUT", "/v1/launches/x"],
      ["DELETE", "/v1/launches/x"],
      ["GET", "/anything"],
    ] as const
  ) {
    for (const token of [null, "", "wrong", `${TOKEN}x`]) {
      expect(codeOf(await call(method, path, { token })))
        .toEqual([401, "unauthorized"]);
    }
  }
});

test("an app without a long enough secret refuses everyone", async () => {
  for (const secret of [undefined, "", "short"]) {
    const answer = await call("GET", "/v1/info", {
      token: secret ?? "",
      env: { POOL_TOKEN: secret },
    });
    expect(codeOf(answer)).toEqual([500, "token_not_configured"]);
  }
});

test("info names the app and what is in its image", async () => {
  expect((await call("GET", "/v1/info")).body).toEqual({
    protocol: 1,
    app: "@josh/cloudflare-swamp-worker",
    swampVersion: "1.2.3",
    codexVersion: "4.5.6",
    claudeVersion: "7.8.9",
    maxWorkers: 3,
    activeWorkers: 0,
  });
});

test("a launch starts each container with its tokens and limits", async () => {
  const two = launch(2);
  const { status, body } = await two.start();
  expect([status, body.accepted, body.launch.over]).toEqual([201, true, false]);
  expect(body.launch.workers).toEqual(
    two.ids.map((id) => ({ id, state: "running" })),
  );
  for (const id of two.ids) {
    expect(container(id).starts).toEqual([{
      image: "image",
      instance: "standard-1",
      enableInternet: true,
      labels: { launch: two.id, worker: id },
      env: {
        SWAMP_ORCHESTRATOR_URL: "wss://swamp.example.com",
        SWAMP_WORKER_TOKEN: WORKER_TOKEN,
        SWAMP_SERVER_TOKEN: SERVER_TOKEN,
        SWAMP_WORKER_MAX_DISPATCHES: "3",
        SWAMP_WORKER_IDLE_TIMEOUT: "300s",
        SWAMP_SERVE_EXTRA_HEADERS: HEADERS,
      },
    }]);
    const [timeout = 0] = container(id).inactivityTimeouts;
    expect(timeout).toBeGreaterThan(3_590_000);
  }
});

test("no token is stored or answered", async () => {
  const one = launch();
  const answer = await one.start();
  const stored = [
    JSON.stringify(answer),
    JSON.stringify(await one.read()),
    await runInDurableObject(
      one.worker(),
      async (_worker, ctx) =>
        JSON.stringify([...(await ctx.storage.list()).entries()]),
    ),
    await runInDurableObject(
      env.Pool.getByName("pool"),
      async (_pool, ctx) =>
        JSON.stringify([...(await ctx.storage.list()).entries()]),
    ),
  ];
  expect(stored[2]).toContain(one.ids[0]);
  expect(stored[3]).toContain(one.id);
  expect(stored.join()).not.toContain("canary");
});

test("the same launch starts nothing twice", async () => {
  const one = launch();
  await one.start();
  const again = await one.start({ serveHeaders: undefined });
  expect([again.status, again.body.accepted]).toEqual([200, false]);
  expect(container(one.ids[0]!).starts).toHaveLength(1);

  const both = launch();
  const answers = await Promise.all([both.start(), both.start()]);
  expect(answers.map(({ body }) => body.accepted).sort())
    .toEqual([false, true]);
  expect(container(both.ids[0]!).starts).toHaveLength(1);
});

test("the same id with other settings is refused", async () => {
  const one = launch();
  await one.start();
  const other = await one.start({ spec: { ...SPEC, maxDispatches: 4 } });
  expect(codeOf(other)).toEqual([409, "launch_conflict"]);
});

test("a launch that does not fit starts nothing", async () => {
  const two = launch(2);
  await two.start();
  const more = launch(2);
  const refused = await more.start();
  expect(codeOf(refused)).toEqual([409, "pool_full"]);
  expect(refused.body.error.message).toContain("1 of 3 are free");
  expect(container(more.ids[0]!).starts).toHaveLength(0);

  await two.exit(0);
  await vi.waitFor(async () => expect((await more.start()).status).toBe(201));
});

test("launches at the same moment stay within the limit", async () => {
  const many = Array.from({ length: 5 }, () => launch());
  const answers = await Promise.all(many.map((one) => one.start()));
  expect(answers.filter(({ status }) => status === 201)).toHaveLength(3);
});

test("invalid requests are refused without repeating their values", async () => {
  const one = launch();
  for (
    const change of [
      { spec: { ...SPEC, lifetimeMs: 21_600_001 } },
      { spec: { ...SPEC, maxDispatches: 0 } },
      { spec: { ...SPEC, serveUrl: "ws://swamp.example.com" } },
      { spec: { ...SPEC, serveUrl: "wss://user:canary@swamp.example.com" } },
      { spec: { ...SPEC, idleTimeoutMs: undefined } },
      { workers: [] },
      { workers: [{ id: "canary has spaces" }] },
      { canary: true },
      { serveHeaders: "canary\u0000" },
    ]
  ) {
    const answer = await one.start(change);
    expect(codeOf(answer)).toEqual([400, "invalid_request"]);
    expect(JSON.stringify(answer.body.error.message)).not.toContain("canary ");
  }
  for (const body of ["canary{", "x".repeat(70_000)]) {
    const answer = await call("PUT", `/v1/launches/${one.id}`, { body });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(answer)).not.toContain("canary");
  }
  expect(codeOf(await call("GET", "/v1/launches/Not_An_Id")))
    .toEqual([400, "invalid_request"]);
  expect(codeOf(await call("GET", "/v1/launches/unknown")))
    .toEqual([404, "launch_not_found"]);
  expect(codeOf(await call("GET", "/v2/info")))
    .toEqual([404, "route_not_found"]);
});

test("the exit code says why a worker ended", async () => {
  for (
    const [exitCode, reason] of [
      [0, "finished"],
      [1, "failed"],
      [101, "not_isolated"],
      [102, "serve_unreachable"],
      [106, "token_refused"],
      [undefined, "lost"],
    ] as const
  ) {
    const one = launch();
    await one.start();
    await one.exit(exitCode);
    await vi.waitFor(async () => {
      const state = await one.read();
      expect(state.over).toBe(true);
      expect(state.workers[0]).toMatchObject({ state: "ended", reason });
    });
  }
});

test("a container that cannot start is reported and takes no place", async () => {
  const one = launch();
  container(one.ids[0]!).failStart = true;
  const { body } = await one.start();
  expect(body.launch.workers[0]).toMatchObject({
    state: "ended",
    reason: "start_failed",
    detail: "no such image",
  });
});

test("stop lets the worker finish, and destroys it if it does not", async () => {
  const polite = launch();
  await polite.start();
  const stopped = await polite.stop(5_000);
  expect(stopped.body.launch.workers[0]).toMatchObject({ reason: "stopped" });
  expect(container(polite.ids[0]!)).toMatchObject({
    signals: [15],
    destroyed: 0,
  });

  const stubborn = launch();
  container(stubborn.ids[0]!).obedient = false;
  await stubborn.start();
  const { body } = await stubborn.stop(100);
  expect(body.launch).toMatchObject({
    over: true,
    workers: [{ state: "ended", reason: "stopped" }],
  });
  expect(container(stubborn.ids[0]!)).toMatchObject({
    signals: [15],
    destroyed: 1,
  });
});

test("stop can be repeated, and a stopped launch cannot start", async () => {
  const one = launch();
  await one.start();
  const first = await one.stop();
  expect((await one.stop()).body).toEqual(first.body);
  expect(codeOf(await one.start())).toEqual([409, "launch_over"]);

  const never = launch();
  const { body } = await never.stop();
  expect(body.launch).toMatchObject({ over: true, workers: [] });
  expect(codeOf(await never.start())).toEqual([409, "launch_over"]);
  expect(container(never.ids[0]!).starts).toHaveLength(0);
});

test("a container is destroyed at its deadline", async () => {
  const one = launch(1, { lifetimeMs: 10_000 });
  await one.start();
  const alarm = await runInDurableObject(
    one.worker(),
    (_worker, ctx) => ctx.storage.getAlarm(),
  );
  expect(alarm).toBeLessThanOrEqual(Date.now() + 10_000);

  await runDurableObjectAlarm(one.worker());
  expect((await one.read()).over).toBe(false);

  vi.setSystemTime(Date.now() + 10_001);
  await runDurableObjectAlarm(one.worker());
  expect(container(one.ids[0]!).destroyed).toBe(1);
  expect((await one.read()).workers[0]).toMatchObject({ reason: "expired" });
});

test("a restarted object watches its container again", async () => {
  const one = launch();
  await one.start();
  await evictDurableObject(one.worker());
  expect((await one.read()).workers[0]).toMatchObject({ state: "running" });
  expect(container(one.ids[0]!).inactivityTimeouts).toHaveLength(2);
  await one.exit(102);
  await vi.waitFor(async () =>
    expect((await one.read()).workers[0]).toMatchObject({
      reason: "serve_unreachable",
    })
  );

  const gone = launch();
  await gone.start();
  await evictDurableObject(gone.worker());
  container(gone.ids[0]!).running = false;
  expect((await gone.read()).workers[0]).toMatchObject({ reason: "lost" });
});

test("only launches with a container are listed, unless all are asked for", async () => {
  const over = launch();
  await over.start();
  await over.stop();
  const active = launch();
  await active.start();
  const list = async (query = ""): Promise<string[]> =>
    (await call("GET", `/v1/launches${query}`)).body.launches
      .map(({ id }: LaunchState) => id);
  expect(await list()).toEqual([active.id]);
  expect(await list("?all=true")).toEqual(
    expect.arrayContaining([active.id, over.id]),
  );
});

test("ended launches are forgotten after a week", async () => {
  const old = launch();
  await old.start();
  await old.stop();
  const pool = env.Pool.getByName("pool");
  await runDurableObjectAlarm(pool);
  expect(await old.read()).toBeDefined();
  vi.setSystemTime(Date.now() + 8 * 86_400_000);
  await runDurableObjectAlarm(pool);
  await runDurableObjectAlarm(old.worker());
  expect(await old.read()).toBeUndefined();
  expect(await old.worker().read()).toBeUndefined();
});
