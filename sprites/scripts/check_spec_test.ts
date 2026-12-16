// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import {
  apiVersions,
  changes,
  fetchSpecs,
  normalize,
  readSnapshots,
  report,
  type Specs,
} from "./check_spec.ts";
import {
  type JsonObject,
  MAX_REPORT_BYTES,
} from "../../scripts/spec_report.ts";

const VERSION = "2026-01-09";
const versionHeader = (version: string): JsonObject => ({
  name: "Sprites-Api-Version",
  in: "header",
  schema: { type: "string", default: version },
});

/** A small spec with every kind of noise and one property named like a keyword. */
function openapi(): JsonObject {
  return {
    openapi: "3.1.0",
    info: { title: "Sprites API", version: VERSION },
    paths: {
      "/v1/things": {
        get: {
          summary: "List things",
          parameters: [
            {
              name: "max_results",
              in: "query",
              description: "Page size",
              schema: { type: "integer", example: 50 },
            },
            versionHeader(VERSION),
          ],
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Thing" },
                },
              },
            },
            "404": {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Problem" },
                },
              },
            },
            default: { $ref: "#/components/schemas/Problem" },
          },
        },
      },
    },
    components: {
      schemas: {
        Thing: {
          type: "object",
          required: ["id", "status"],
          properties: {
            id: { type: "string" },
            description: { type: "string", description: "Free text" },
            status: { type: "string", enum: ["cold", "warm"] },
          },
        },
        Problem: {
          type: "object",
          properties: { cause: { $ref: "#/components/schemas/Cause" } },
        },
        Cause: { type: "string" },
        Unreferenced: { type: "string" },
      },
    },
  };
}
const asyncapi = {
  asyncapi: "3.0.0",
  info: { version: VERSION },
  channels: {
    watch: {
      address: "/v1/watch",
      bindings: {
        ws: {
          headers: {
            type: "object",
            description: "Upgrade headers",
            properties: {
              "Sprites-Api-Version": { type: "string", default: VERSION },
            },
          },
        },
      },
    },
  },
};
function specs(changed: Partial<Specs> = {}): Specs {
  return {
    openapi: normalize(openapi()),
    asyncapi: normalize(asyncapi),
    versions: [VERSION, "2026-12-01"],
    ...changed,
  };
}
/** Apply one textual change to the raw spec and compare the normalized results. */
function drift(from: string, to: string): ReturnType<typeof changes> {
  const text = JSON.stringify(openapi());
  assertStringIncludes(text, from);
  const changed: JsonObject = JSON.parse(text.replace(from, to));
  return changes(normalize(openapi()), normalize(changed));
}

Deno.test("normalization drops noise, error-only schemas, and key order", () => {
  assertEquals(
    JSON.stringify(normalize(openapi())),
    JSON.stringify({
      components: {
        schemas: {
          Thing: {
            properties: {
              description: { type: "string" },
              id: { type: "string" },
              status: { enum: ["cold", "warm"], type: "string" },
            },
            required: ["id", "status"],
            type: "object",
          },
          Unreferenced: { type: "string" },
        },
      },
      info: { version: VERSION },
      openapi: "3.1.0",
      paths: {
        "/v1/things": {
          get: {
            parameters: [
              { in: "query", name: "max_results", schema: { type: "integer" } },
            ],
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Thing" },
                  },
                },
              },
            },
          },
        },
      },
    }),
  );
  assertEquals(normalize(asyncapi), {
    asyncapi: "3.0.0",
    channels: {
      watch: {
        address: "/v1/watch",
        bindings: { ws: { headers: { properties: {}, type: "object" } } },
      },
    },
    info: { version: VERSION },
  });
});

Deno.test("a schema shared by an error and a success response is kept", () => {
  const document = openapi();
  const text = JSON.stringify(document).replace(
    '"id":{"type":"string"}',
    '"id":{"$ref":"#/components/schemas/Cause"}',
  );
  const { components } = normalize(JSON.parse(text));
  assertStringIncludes(JSON.stringify(components), '"Cause"');
  assert(!JSON.stringify(components).includes('"Problem"'));
});

Deno.test("a noise-only change is not drift", () => {
  const text = JSON.stringify(openapi())
    .replace("List things", "List every thing")
    .replace("Page size", "Results per page")
    .replace('"example":50', '"example":10')
    .replace(`"default":"${VERSION}"`, '"default":"2027-01-01"')
    .replace('"404"', '"410"')
    .replace('"Cause":{"type":"string"}', '"Cause":{"type":"integer"}')
    .replace('["cold","warm"]', '["warm","cold"]')
    .replace('["id","status"]', '["status","id"]');
  assertNotEquals(text, JSON.stringify(openapi()));
  assertEquals(
    report(specs(), specs({ openapi: normalize(JSON.parse(text)) })),
    null,
  );
});

Deno.test("real changes are drift", async (t) => {
  await t.step("a new operation", () => {
    const found = drift(
      '"/v1/things":{',
      '"/v1/things":{"post":{"responses":{"201":{}}},',
    );
    assertEquals(found, [{
      kind: "Added",
      group: "Operations",
      label: "POST /v1/things",
      lines: ["+ responses.201: {}"],
    }]);
  });
  await t.step("a removed operation", () => {
    const { paths: _, ...rest } = openapi();
    const found = changes(normalize(openapi()), normalize(rest));
    assertEquals(found[0].kind, "Removed");
    assertEquals(found[0].label, "GET /v1/things");
  });
  await t.step("a new enum value", () => {
    const [change, ...others] = drift('"warm"]', '"warm","stopped"]');
    assertEquals(others, []);
    assertEquals([change.kind, change.label], ["Changed", "Thing"]);
    assertEquals(change.lines, ['+ properties.status.enum[]: "stopped"']);
  });
  await t.step("a field becoming nullable", () => {
    const [change] = drift(
      '"id":{"type":"string"}',
      '"id":{"type":["string","null"]}',
    );
    assertEquals(change.label, "Thing");
    assertEquals(change.lines, ['+ properties.id.type[]: "null"']);
  });
  await t.step("a renamed query parameter", () => {
    const [change] = drift('"max_results"', '"page_size"');
    assertEquals(change.label, "GET /v1/things");
    assertStringIncludes(
      change.lines.join("\n"),
      '- parameters[query max_results].name: "max_results"',
    );
    assertStringIncludes(
      change.lines.join("\n"),
      '+ parameters[query page_size].name: "page_size"',
    );
  });
  await t.step("a property named like a prose keyword", () => {
    const [change] = drift(
      '"description":{"type":"string","description":"Free text"},',
      "",
    );
    assertEquals(change.lines, ['- properties.description.type[]: "string"']);
  });
  await t.step("a WebSocket channel address", () => {
    const moved = normalize(
      JSON.parse(JSON.stringify(asyncapi).replace("/v1/watch", "/v1/follow")),
    );
    assertStringIncludes(
      report(specs(), specs({ asyncapi: moved })) ?? "",
      "- Changed `channel watch`",
    );
  });
});

Deno.test("the report names changes before their details and says what to do", () => {
  const changed = JSON.stringify(openapi())
    .replace('"warm"]', '"warm","stopped"]')
    .replace('"/v1/things":{', '"/v1/things":{"post":{"responses":{}},');
  const body = report(
    specs(),
    specs({ openapi: normalize(JSON.parse(changed)) }),
  );
  assert(body);
  const positions = [
    "deno task spec:update",
    "- Added `POST /v1/things`",
    "- Changed `Thing`",
    "## Details",
    '+ properties.status.enum[]: "stopped"',
  ].map((text) => body.indexOf(text));
  assert(positions.every((position) => position >= 0));
  assertEquals(positions, positions.toSorted((a, b) => a - b));
});

Deno.test("API versions alert only when the known list changes", () => {
  const index =
    "- [openapi](/sprites/api/2026-12-01/openapi.json)\n- [openapi](/sprites/api/2026-01-09/openapi.json)\n- [a](/sprites/api/asyncapi.json)\n- [b](https://docs.fly.io/sprites/api/2026-12-01/sprites/x.md): since 2027-09-09";
  assertEquals(apiVersions(index), [VERSION, "2026-12-01"]);
  assertEquals(report(specs(), specs({ versions: apiVersions(index) })), null);
  const body = report(
    specs(),
    specs({ versions: [VERSION, "2027-03-01"] }),
  );
  assertStringIncludes(body ?? "", "- Added `2027-03-01`");
  assertStringIncludes(body ?? "", "- No longer listed `2026-12-01`");
  assertThrows(() => apiVersions("# Fly.io"), Error, "no dated");
});

Deno.test("a very large change fits in an issue and still lists its names", () => {
  const document = openapi();
  const many = Object.fromEntries(
    Array.from({ length: 3_000 }, (_, index) => [`/v1/many/${index}`, {
      get: {
        responses: { "200": {} },
        operationId: `é${"x".repeat(1_000)}`,
      },
    }]),
  );
  const body = report(
    specs(),
    specs({ openapi: normalize({ ...document, paths: many }) }),
  );
  assert(body);
  assert(new TextEncoder().encode(body).length <= MAX_REPORT_BYTES);
  assertStringIncludes(body, "- Added `GET /v1/many/0`");
  assertStringIncludes(body, " more\n");
  assertStringIncludes(body, "do not fit here");
});

Deno.test("spec text cannot mention people or escape its code block", () => {
  const hostile = "/v1/`@octocat`\n```\n@octocat <!-- ";
  const document = openapi();
  const body = report(
    specs(),
    specs({
      openapi: normalize({
        ...document,
        paths: {
          [hostile]: { get: { operationId: "```\n@octocat", responses: {} } },
        },
      }),
    }),
  );
  assert(body);
  assertStringIncludes(body, "octocat");
  assert(!body.includes("@octocat"));
  const fences = body.split("\n").filter((line) => line.includes("```"));
  assert(fences.every((line) => /^\s*```(sh|diff)?$/.test(line)));
  assertEquals(fences.length % 2, 0);
});

Deno.test("a failed fetch or parse rejects instead of reporting", async (t) => {
  const index = `/sprites/api/${VERSION}/openapi.json`;
  const respond =
    (replace: (url: string) => Response | undefined) => (url: string) =>
      Promise.resolve(
        replace(url) ?? new Response(
          url.endsWith("llms.txt")
            ? index
            : JSON.stringify(url.includes("asyncapi") ? asyncapi : openapi()),
        ),
      );
  const good = await fetchSpecs(respond(() => undefined), 0);
  assertEquals(report(specs({ versions: [VERSION] }), good), null);

  const cases: [string, string, () => Response, string][] = [
    ["missing", "asyncapi", () => new Response("", { status: 404 }), "404"],
    ["down", "openapi", () => new Response("", { status: 503 }), "503"],
    ["HTML", "openapi", () => new Response("<html>"), "not valid JSON"],
    ["cut off", "asyncapi", () => new Response('{"asyncapi":'), "not valid"],
    ["other JSON", "openapi", () => new Response("{}"), "not an openapi"],
    [
      "other version",
      "openapi",
      () =>
        new Response(
          JSON.stringify({ ...openapi(), info: { version: "2026-12-01" } }),
        ),
      "describes version 2026-12-01",
    ],
    [
      "no paths",
      "openapi",
      () => new Response(JSON.stringify({ ...openapi(), paths: {} })),
      "has no paths",
    ],
    ["no versions", "llms.txt", () => new Response("# Fly.io"), "no dated"],
  ];
  for (const [name, source, response, message] of cases) {
    await t.step(name, async () => {
      const isSource = (url: string): boolean =>
        source === "openapi"
          ? url.includes("openapi.json")
          : url.includes(source);
      await assertRejects(
        () =>
          fetchSpecs(
            respond((url) => isSource(url) ? response() : undefined),
            0,
          ),
        Error,
        message,
      );
    });
  }
});

Deno.test("a transient failure is retried", async () => {
  let failures = 0;
  const { versions } = await fetchSpecs((url) => {
    if (failures < 2 && url.includes("openapi.json")) {
      failures++;
      return Promise.reject(new TypeError("connection reset"));
    }
    return Promise.resolve(
      new Response(
        url.endsWith("llms.txt")
          ? `/sprites/api/${VERSION}/openapi.json`
          : JSON.stringify(url.includes("asyncapi") ? asyncapi : openapi()),
      ),
    );
  }, 0);
  assertEquals([failures, versions], [2, [VERSION]]);
});

Deno.test("the committed snapshots are normalized", async () => {
  const snapshots = await readSnapshots();
  for (const snapshot of [snapshots.openapi, snapshots.asyncapi]) {
    assertEquals(
      JSON.stringify(normalize(snapshot)),
      JSON.stringify(snapshot),
    );
  }
  assert(snapshots.versions.includes(VERSION));
});
