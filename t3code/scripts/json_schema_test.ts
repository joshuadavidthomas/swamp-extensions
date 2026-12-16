// SPDX-License-Identifier: MIT
import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.14";
import type { JsonObject } from "../../scripts/spec_report.ts";
import {
  examples,
  infer,
  problems,
  SchemaError,
  simplify,
} from "./json_schema.ts";

const TASK = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1 },
    status: { type: "string", enum: ["open", "done"] },
    owner: { $ref: "#/$defs/Person" },
    tags: { type: "array", items: { type: "string" } },
    note: { type: ["string", "null"] },
  },
  required: ["title", "status"],
  $defs: {
    Person: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
};

Deno.test("a value's shape keeps types and no values", () => {
  assertEquals(infer({ id: "a", sizes: [1, 2], mixed: [1, "a"], empty: [] }), {
    type: "object",
    properties: {
      id: { type: "string" },
      sizes: { type: "array", items: { type: "number" } },
      mixed: {
        type: "array",
        items: { anyOf: [{ type: "number" }, { type: "string" }] },
      },
      empty: { type: "array" },
    },
    required: ["empty", "id", "mixed", "sizes"],
  });
});

Deno.test("schemas with one meaning simplify to one form", () => {
  const nullable = { type: ["string", "null"] };
  assertEquals(
    simplify({ anyOf: [{ type: "string" }, { type: "null" }] }),
    nullable,
  );
  assertEquals(
    simplify({ anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }),
    { type: ["string", "null"], enum: ["a", null] },
  );
  assertEquals(
    simplify({
      type: "object",
      additionalProperties: true,
      properties: {
        // A property named like a keyword is still a property.
        maximum: { type: "integer", maximum: Number.MAX_SAFE_INTEGER },
        ratio: {
          anyOf: [
            { type: "number" },
            { type: "string", enum: ["NaN", "Infinity", "-Infinity"] },
          ],
        },
      },
    }),
    {
      type: "object",
      properties: { maximum: { type: "integer" }, ratio: { type: "number" } },
    },
  );
});

Deno.test("examples fit their schema and use every field and choice", () => {
  const found = examples(TASK);
  assertEquals(found.flatMap((value) => problems(TASK, value)), []);
  assertEquals(found[0], { title: "x", status: "open" });
  const used = new Set(found.flatMap((value) => Object.keys(value!)));
  assertEquals([...used].sort(), Object.keys(TASK.properties).sort());
  assertEquals(
    found.some((value) => JSON.stringify(value).includes("done")),
    true,
  );
  assertEquals(
    found.some((value) => JSON.stringify(value).includes("null")),
    true,
  );
});

Deno.test("a schema that takes anything gives no example", () => {
  assertEquals(examples({}), []);
  assertEquals(examples(true), []);
});

Deno.test("problems name the field and what is wrong with it", () => {
  const cases: [JsonObject, string[]][] = [
    [{ title: "a", status: "open" }, []],
    [{ status: "open" }, ["value: has no title"]],
    [{ title: 1, status: "open" }, ["title: is not string"]],
    [{ title: "", status: "open" }, ["title: is shorter than 1"]],
    [{ title: "a", status: "x" }, [
      'status: is "x", not one of the listed values',
    ]],
    [{ title: "a", status: "open", extra: 1 }, [
      "extra: is not a known field",
    ]],
    [{ title: "a", status: "open", owner: {} }, ["owner: has no name"]],
    [{ title: "a", status: "open", tags: ["a", 1] }, [
      "tags[1]: is not string",
    ]],
    [{ title: "a", status: "open", tags: null }, ["tags: is not array"]],
  ];
  for (const [value, expected] of cases) {
    assertEquals(problems(TASK, value), expected);
  }
});

Deno.test("null passes only for optional fields, and only when asked", () => {
  const value = { title: null, status: "open", tags: null };
  assertEquals(problems(TASK, value, { optionalNulls: true }), [
    "title: is not string",
  ]);
});

Deno.test("notes in a schema change nothing", () => {
  const notes = {
    $comment: "a",
    deprecated: true,
    examples: ["b"],
    readOnly: true,
    writeOnly: true,
  };
  const schema = { ...notes, type: "string" };
  assertEquals(examples(schema), examples({ type: "string" }));
  assertEquals(problems(schema, "a"), []);
  assertEquals(problems(schema, 1), ["value: is not string"]);
});

Deno.test("a schema this module cannot judge is an error, not a pass", () => {
  const unusable: JsonObject[] = [{ if: {} }, { $ref: "#/$defs/Missing" }];
  for (const schema of unusable) {
    assertThrows(() => problems(schema, "a"), SchemaError);
    assertThrows(() => examples(schema), SchemaError);
  }
  assertThrows(
    () => examples({ type: "string", pattern: "^no example$" }),
    SchemaError,
  );
});
