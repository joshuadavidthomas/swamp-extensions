// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { withMockedFetch } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import {
  globalArgs,
  json,
  registerRouteCases,
  runnable,
  testContext,
} from "./test_support.ts";
const checkpoint = {
  id: "v1",
  create_time: "2026-01-02T00:00:00Z",
  comment: "safe",
};

registerRouteCases([{
  name: "listCheckpoints",
  args: {},
  httpMethod: "GET",
  path: "/v1/sprites/demo%20sprite/checkpoints",
  response: json([checkpoint]),
  output: "listCheckpoints",
}, {
  name: "listCheckpoints",
  args: { includeAuto: true, includeUnhealthy: false },
  httpMethod: "GET",
  path:
    "/v1/sprites/demo%20sprite/checkpoints?includeAuto=true&includeUnhealthy=false",
  response: json([{ ...checkpoint, is_auto: true, health: "" }]),
  output: "listCheckpoints",
}]);

Deno.test("listCheckpoints treats null as no checkpoints and keeps is_auto", async () => {
  for (const listed of [null, [{ ...checkpoint, is_auto: true }]]) {
    const context = testContext(globalArgs);
    await withMockedFetch(
      [json(listed)],
      () => runnable("listCheckpoints").execute({}, context),
    );
    assertEquals(context.getWrittenResources()[0].data, {
      checkpoints: listed ?? [],
    });
  }
});

Deno.test("listCheckpointHistory saves one match per plain-text line", async () => {
  for (
    const [body, matches] of [
      ["v3 first\nv4 second\n", ["v3 first", "v4 second"]],
      ["", []],
    ] as const
  ) {
    const context = testContext(globalArgs);
    const { calls } = await withMockedFetch(
      [new Response(body)],
      () =>
        runnable("listCheckpointHistory").execute({ history: "v2" }, context),
    );
    assertEquals(
      calls[0].url,
      "https://api.sprites.dev/v1/sprites/demo%20sprite/checkpoints?history=v2",
    );
    assertEquals(context.getWrittenResources()[0].data, {
      history: "v2",
      matches: [...matches],
    });
  }
});
