// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import { parseReply } from "./reply.ts";
import type { JsonValue } from "./schemas.ts";

const Reply = z.object({
  id: z.string(),
  link: z.string().optional(),
  owner: z.string().nullable().optional(),
  tasks: z.array(z.object({
    prompt: z.string().optional(),
    tags: z.array(z.string()),
  })).default([]),
});

Deno.test("a null in an optional field counts as a field left out", () => {
  const reply = {
    id: "a",
    link: null,
    owner: null,
    tasks: [
      { prompt: "Go", tags: ["x"] },
      { prompt: null, tags: [] },
    ],
  };
  assertEquals(parseReply(Reply, reply).data, {
    id: "a",
    // The schema takes this null, so it stays.
    owner: null,
    tasks: [{ prompt: "Go", tags: ["x"] }, { tags: [] }],
  });
  assertEquals(reply.tasks[1].prompt, null);
});

Deno.test("null elsewhere is still a problem, named as T3 Code sent it", () => {
  const task = { tags: [] };
  const cases: [JsonValue, PropertyKey[], string][] = [
    [{ id: null }, ["id"], "received null"],
    [{ id: "a", link: null, tasks: [{ tags: [null] }] }, ["link"], "null"],
    [{ id: "a", tasks: [task, { tags: null }] }, ["tasks", 1, "tags"], "null"],
    [{ id: "a", link: 1 }, ["link"], "received number"],
    [null, [], "received null"],
  ];
  for (const [reply, path, message] of cases) {
    const [issue] = parseReply(Reply, reply).error?.issues ?? [];
    assertEquals(issue.path, path);
    assertEquals(issue.message.includes(message), true, issue.message);
  }
});

Deno.test("a null under a name T3 Code chose counts as left out", () => {
  const Sizes = z.object({ sizes: z.record(z.string(), z.number()) });
  assertEquals(
    parseReply(Sizes, { sizes: { a: 1, b: null } }).data,
    { sizes: { a: 1 } },
  );
});

Deno.test("a null inside a choice of schemas is still a problem", () => {
  const Choice = z.object({
    by: z.union([z.object({ name: z.string().optional() }), z.string()]),
  });
  const [issue] = parseReply(Choice, { by: { name: null } }).error?.issues ??
    [];
  assertEquals(issue.path, ["by"]);
});
