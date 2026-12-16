// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { withMockedFetch } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import {
  childArgs,
  json,
  ndjson,
  noContent,
  sprite,
  testContext,
} from "./_lib/test_support.ts";
import { model } from "./checkpoint.ts";

const globalArgs = { ...childArgs, name: "golden" };
const parent = { name: sprite.name, id: sprite.id };
const checkpoint = {
  id: "v/1",
  create_time: "2026-01-02T00:00:00Z",
  comment: "safe",
};
const checkpointStream =
  '{"type":"info","data":"working","time":"2026-01-02T00:00:00Z"}\n' +
  '{"type":"complete","data":"done","time":"2026-01-02T00:00:01Z"}\n';

Deno.test("checkpoint create binds the new checkpoint even if unhealthy, including when retaking a bound slot", async () => {
  for (const bound of [false, true]) {
    const test = testContext(globalArgs, {
      storedResources: bound
        ? { state: { ...checkpoint, id: "old", sprite: parent } }
        : {},
    });
    const unhealthy = { ...checkpoint, health: "mount_failed" };
    let body: unknown;
    const { result, calls } = await withMockedFetch(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/checkpoint")) {
        body = await req.json();
        return ndjson(checkpointStream);
      }
      if (url.pathname.endsWith("/checkpoints")) {
        // The clock on an existing checkpoint is ahead, so time alone would pick it.
        const existing = [
          { ...checkpoint, id: "older", create_time: "2027-01-01T00:00:00Z" },
          { ...checkpoint, id: "oldest", create_time: "2025-12-31T00:00:00Z" },
        ];
        return json(body ? [unhealthy, ...existing] : existing);
      }
      return json(sprite);
    }, () => model.methods.create.execute({ comment: "safe" }, test));
    assertEquals(calls.map((c) => c.method), ["GET", "GET", "POST", "GET"]);
    assertEquals(
      calls[0].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite",
    );
    assertEquals(
      calls[2].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite/checkpoint",
    );
    for (const list of [calls[1], calls[3]]) {
      assertEquals(
        list.url,
        "https://api.sprites.dev/v1/sprites/demo%20sprite/checkpoints?includeUnhealthy=true",
      );
    }
    assertEquals(calls[2].headers.authorization, "Bearer test-token");
    assertEquals(body, { comment: "safe" });
    assertEquals(result.dataHandles.length, 2);
    assertEquals(test.getWrittenResources().map((w) => w.specName), [
      "create",
      "state",
    ]);
    assertEquals(test.getWrittenResources()[1].data, {
      ...unhealthy,
      sprite: parent,
    });
  }
});
Deno.test("checkpoint get, restore and lookup use the saved or adopted id", async () => {
  for (const name of ["get", "restore", "lookup"] as const) {
    const test = testContext(globalArgs, {
      storedResources: name === "lookup"
        ? {}
        : { state: { ...checkpoint, sprite: parent } },
    });
    const { calls } = await withMockedFetch(
      [
        json(sprite),
        name === "restore" ? ndjson(checkpointStream) : json(checkpoint),
      ],
      () =>
        model.methods[name].execute(
          (name === "lookup" ? { checkpoint_id: checkpoint.id } : {}) as never,
          test,
        ),
    );
    assertEquals(
      calls[0].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite",
    );
    assertEquals(calls[0].method, "GET");
    assertEquals(calls[1].method, name === "restore" ? "POST" : "GET");
    assertEquals(
      calls[1].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite/checkpoints/v%2F1" +
        (name === "restore" ? "/restore" : ""),
    );
    assertEquals(calls[1].headers.authorization, "Bearer test-token");
    assertEquals(
      test.getWrittenResources()[0].specName,
      name === "restore" ? "restore" : "state",
    );
    if (name !== "restore") {
      assertEquals(test.getWrittenResources()[0].data, {
        ...checkpoint,
        sprite: parent,
      });
    }
  }
});
Deno.test("checkpoint refuses unbound non-binding methods and all methods on a replaced Sprite", async () => {
  for (
    const name of ["get", "restore", "delete", "create", "lookup"] as const
  ) {
    for (const bound of [false, true]) {
      if (!bound && (name === "create" || name === "lookup")) continue;
      const test = testContext(globalArgs, {
        storedResources: bound
          ? { state: { ...checkpoint, sprite: parent } }
          : {},
      });
      const { calls } = await withMockedFetch(
        bound ? [json({ ...sprite, id: "replacement" })] : [],
        () =>
          assertRejects(
            () =>
              model.methods[name].execute(
                model.methods[name].arguments.parse(
                  name === "lookup" ? { checkpoint_id: checkpoint.id } : {},
                ) as never,
                test,
              ),
            Error,
            bound ? "replaced" : "No Sprite identity is saved",
          ),
      );
      assertEquals(calls.length, bound ? 1 : 0);
      assertEquals(test.getWrittenResources(), []);
    }
  }
});
Deno.test("checkpoint NDJSON rejects provider errors, malformed events, and incomplete streams", async () => {
  for (
    const body of [
      '{"type":"error","error":"disk full","time":"2026-01-02T00:00:00Z"}\n',
      '{"type":"info","data":"working","time":"2026-01-02T00:00:00Z"}\n',
      "{broken}\n",
    ]
  ) {
    const test = testContext(globalArgs);
    await withMockedFetch(
      [json(sprite), json([]), ndjson(body)],
      () => assertRejects(() => model.methods.create.execute({}, test), Error),
    );
    assertEquals(test.getWrittenResources(), []);
  }
});
Deno.test("checkpoint creation never saves a checkpoint that existed before it", async () => {
  for (const listed of [null, [checkpoint]]) {
    const test = testContext(globalArgs);
    await withMockedFetch(
      [json(sprite), json(listed), ndjson(checkpointStream), json(listed)],
      () =>
        assertRejects(
          () => model.methods.create.execute({}, test),
          Error,
          "no new checkpoint was listed",
        ),
    );
    assertEquals(test.getWrittenResources(), []);
  }
});

Deno.test("checkpoint streams ignore keepalive events", async () => {
  const keepalive = '{"type":"keepalive","time":"2026-01-02T00:00:00Z"}\n';
  for (const name of ["create", "restore"] as const) {
    const test = testContext(globalArgs, {
      storedResources: { state: { ...checkpoint, sprite: parent } },
    });
    await withMockedFetch(
      [
        json(sprite),
        ...(name === "create" ? [json([])] : []),
        ndjson(keepalive + checkpointStream + keepalive),
        json([checkpoint]),
      ],
      () => model.methods[name].execute({}, test),
    );
    const progress = test.getWrittenResources()[0];
    assertEquals(progress.specName, name);
    assertEquals(
      (progress.data.events as { type: string }[]).map((event) => event.type),
      ["info", "complete"],
    );
  }
});
Deno.test("checkpoint keepalives alone do not complete a stream", async () => {
  const test = testContext(globalArgs);
  await withMockedFetch(
    [
      json(sprite),
      json([]),
      ndjson('{"type":"keepalive","time":"2026-01-02T00:00:00Z"}\n'),
    ],
    () =>
      assertRejects(
        () => model.methods.create.execute({}, test),
        Error,
        "without a complete event",
      ),
  );
  assertEquals(test.getWrittenResources(), []);
});
Deno.test("checkpoint stream errors report the error class but not its text", async () => {
  const test = testContext(globalArgs);
  await withMockedFetch(
    [
      json(sprite),
      json([]),
      ndjson(
        '{"type":"error","error":"private","code":"disk_full","time":"2026-01-02T00:00:00Z"}\n',
      ),
    ],
    async () => {
      const error = await assertRejects(
        () => model.methods.create.execute({}, test),
        Error,
        "(disk_full)",
      );
      assertEquals(error.message.includes("private"), false);
    },
  );
});
Deno.test("checkpoint get preserves is_auto and history", async () => {
  const test = testContext(globalArgs, {
    storedResources: { state: { ...checkpoint, sprite: parent } },
  });
  const current = { ...checkpoint, is_auto: false, history: ["v0"] };
  await withMockedFetch(
    [json(sprite), json(current)],
    () => model.methods.get.execute({}, test),
  );
  assertEquals(test.getWrittenResources()[0].data, {
    ...current,
    sprite: parent,
  });
});
Deno.test("checkpoint delete accepts absence and preserves its state on other failures", async () => {
  for (const status of [204, 404, 409]) {
    const test = testContext(globalArgs, {
      storedResources: { state: { ...checkpoint, sprite: parent } },
    });
    const { calls } = await withMockedFetch(
      [
        json(sprite),
        status === 204 ? noContent() : json({ error: "failed" }, status),
      ],
      async () => {
        const run = () => model.methods.delete.execute({}, test);
        if (status === 409) await assertRejects(run, Error, "HTTP 409");
        else await run();
      },
    );
    assertEquals(calls.map((call) => call.method), ["GET", "DELETE"]);
    assertEquals(
      calls[1].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite/checkpoints/v%2F1",
    );
    assertEquals(test.getDeletedResources(), status === 409 ? [] : ["state"]);
  }
});
