// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { inert, type JsonObject } from "../../scripts/spec_report.ts";
import {
  AGENT_IMPORTS,
  APP_PACKAGES,
  CONTAINER_PACKAGES,
  fetchLatest,
  isBehind,
  type Latest,
  latestUrl,
  missingExports,
  parseVersion,
  type Pinned,
  readPinned,
  report,
  run,
} from "./check_drift.ts";

function exportsMap(subpaths: readonly string[] = AGENT_IMPORTS): JsonObject {
  return Object.fromEntries(
    subpaths.map((subpath) => [
      subpath === "agents" ? "." : `./${subpath.slice("agents/".length)}`,
      { import: "./dist/index.js" },
    ]),
  );
}

function manifest(
  name: string,
  version: string,
  exports: JsonObject = exportsMap(),
): JsonObject {
  return { name, version, exports };
}

function pinned(): Pinned {
  return {
    app: new Map([
      ["agents", "0.37.1"],
      ["wrangler", "4.175.0"],
      ["@cloudflare/workers-types", "5.20261216.1"],
    ]),
    container: new Map([
      ["agents", "0.37.1"],
      ["@anthropic-ai/claude-code", "2.1.289"],
      ["@openai/codex", "0.157.0"],
    ]),
  };
}

function latest(): Map<string, Latest> {
  const versions: Array<[string, string]> = [
    ["agents", "0.37.1"],
    ["wrangler", "4.175.0"],
    ["@cloudflare/workers-types", "5.20261216.1"],
    ["@anthropic-ai/claude-code", "2.1.289"],
    ["@openai/codex", "0.157.0"],
  ];
  return new Map(
    versions.map(([name, version]) => [
      name,
      { version, manifest: manifest(name, version) },
    ]),
  );
}

Deno.test("the pinned versions are read from both lock files", async () => {
  const versions = await readPinned();
  for (const name of APP_PACKAGES) {
    assertMatch(versions.app.get(name) ?? "", /^\d+\.\d+\.\d+$/);
  }
  for (const name of CONTAINER_PACKAGES) {
    assertMatch(versions.container.get(name) ?? "", /^\d+\.\d+\.\d+$/);
  }
  assertEquals(
    versions.container.get("agents"),
    versions.app.get("agents"),
  );
});

Deno.test("the container's agents package must equal the app's", async () => {
  await assertRejects(
    () =>
      readPinned((lockFile, name) =>
        Promise.resolve(
          name === "agents" && lockFile.includes("container")
            ? "0.38.0"
            : "0.37.1",
        )
      ),
    Error,
    "container's agents package",
  );
});

Deno.test("versions compare numerically and reject non-stable versions", async () => {
  assert(isBehind("0.157.0", "0.179.0"));
  assert(isBehind("4.175.0", "4.176.0"));
  assert(isBehind("5.20261215.9", "5.20261216.1"));
  assertEquals(isBehind("0.37.1", "0.37.1"), false);
  assertEquals(isBehind("2.0.0", "1.9.9"), false);
  for (const version of ["latest", "0.37.1-nightly.1", "0.37"]) {
    await assertRejects(
      () => Promise.resolve().then(() => parseVersion(version)),
      Error,
      "not a stable npm version",
    );
  }
});

Deno.test("matching versions and exports are not drift", () => {
  assertEquals(report(pinned(), latest()), null);
});

Deno.test("every package behind is reported with pinned and latest versions", () => {
  const current = latest();
  current.set("agents", {
    version: "0.38.0",
    manifest: manifest("agents", "0.38.0"),
  });
  current.set("wrangler", {
    version: "4.176.0",
    manifest: manifest("wrangler", "4.176.0"),
  });
  current.set("@anthropic-ai/claude-code", {
    version: "2.1.352",
    manifest: manifest("@anthropic-ai/claude-code", "2.1.352"),
  });
  current.set("@openai/codex", {
    version: "0.179.0",
    manifest: manifest("@openai/codex", "0.179.0"),
  });
  const body = report(pinned(), current) ?? "";
  for (
    const line of [
      "- `agents` (app and container): pinned `0.37.1`, latest `0.38.0`",
      "- `wrangler` (app): pinned `4.175.0`, latest `4.176.0`",
      `- \`${
        inert("@anthropic-ai/claude-code")
      }\` (container): pinned \`2.1.289\`, latest \`2.1.352\``,
      `- \`${
        inert("@openai/codex")
      }\` (container): pinned \`0.157.0\`, latest \`0.179.0\``,
      "deno task pack",
    ]
  ) assertStringIncludes(body, line);
  assertEquals(
    body.split("\n").filter((line) => line.startsWith("- `agents`")).length,
    1,
  );
  assert(!body.includes("workers-types` (app): pinned"));
});

Deno.test("a removed agents export is drift", () => {
  const current = latest();
  const kept = AGENT_IMPORTS.filter((subpath) =>
    subpath !== "agents/harness/container/runtime"
  );
  current.set("agents", {
    version: "0.38.0",
    manifest: manifest("agents", "0.38.0", exportsMap(kept)),
  });
  const body = report(pinned(), current) ?? "";
  assertStringIncludes(body, "## Exports no longer offered");
  assertStringIncludes(body, "`0.38.0`");
  assertStringIncludes(body, "- `agents/harness/container/runtime`");
  assertEquals(missingExports(exportsMap()), []);
});

Deno.test("subpath exports handle the root, null entries, and patterns", async () => {
  assertEquals(missingExports({ ".": "./dist/index.js" }, ["agents"]), []);
  assertEquals(
    missingExports(
      { "./lifecycle": null },
      ["agents", "agents/lifecycle"],
    ),
    ["agents", "agents/lifecycle"],
  );
  assertEquals(
    missingExports({ "./*": "./dist/*.js" }, ["agents/harness/pi"]),
    [],
  );
  assertEquals(
    missingExports({ "./harness/*": "./dist/harness/*/index.js" }, [
      "agents/harness/container/runtime",
    ]),
    [],
  );
  assertEquals(
    missingExports({ "./other/*": "./dist/other/*.js" }, [
      "agents/harness/container/runtime",
    ]),
    ["agents/harness/container/runtime"],
  );
  await assertRejects(
    () => Promise.resolve().then(() => missingExports(undefined)),
    Error,
    "no exports map",
  );
});

Deno.test("fetchLatest reads each latest manifest from the registry", async () => {
  const requested: string[] = [];
  const fetcher = (url: string) => {
    requested.push(url);
    const name = url.replace("https://registry.npmjs.org/", "").replace(
      "/latest",
      "",
    );
    return Promise.resolve(
      Response.json(manifest(name, "1.2.3")),
    );
  };
  const found = await fetchLatest(fetcher, 0);
  assertEquals(
    requested.sort(),
    [
      "agents",
      "@cloudflare/computer",
      "@earendil-works/chord",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-durable",
      "@earendil-works/pi-schema",
      "@earendil-works/pi-telemetry",
      "wrangler",
      "@cloudflare/workers-types",
      "@anthropic-ai/claude-code",
      "@openai/codex",
    ].map(latestUrl).sort(),
  );
  assertEquals(found.get("agents")?.version, "1.2.3");
});

Deno.test("a failed fetch or bad manifest rejects", async (t) => {
  const respond = (response: Response) => () => Promise.resolve(response);
  const cases: [string, () => Promise<Response>, string][] = [
    ["missing", respond(new Response("", { status: 404 })), "404"],
    ["down", respond(new Response("", { status: 503 })), "503"],
    ["HTML", respond(new Response("<html>")), "not valid JSON"],
    [
      "wrong name",
      respond(Response.json(manifest("other", "1.2.3"))),
      "describes",
    ],
    ["no version", respond(Response.json({ name: "agents" })), "no version"],
    [
      "prerelease",
      respond(Response.json(manifest("agents", "1.2.3-nightly.1"))),
      "not a stable npm version",
    ],
  ];
  for (const [name, response, message] of cases) {
    await t.step(name, async () => {
      await assertRejects(
        () => fetchLatest(() => response(), 0),
        Error,
        message,
      );
    });
  }
});

Deno.test("the exit status tells drift from no drift", async () => {
  const quiet = () => {};
  assertEquals(
    await run(
      () => Promise.resolve(pinned()),
      () => Promise.resolve(latest()),
      quiet,
    ),
    0,
  );
  const behind = latest();
  behind.set("@openai/codex", {
    version: "0.179.0",
    manifest: manifest("@openai/codex", "0.179.0"),
  });
  assertEquals(
    await run(
      () => Promise.resolve(pinned()),
      () => Promise.resolve(behind),
      quiet,
    ),
    10,
  );
});

async function importedSubpaths(): Promise<string[]> {
  const found = new Set<string>();
  for (
    const folder of [
      new URL("../app/src/", import.meta.url),
      new URL("../app/container/", import.meta.url),
    ]
  ) {
    for await (const entry of Deno.readDir(folder)) {
      if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
      const source = await Deno.readTextFile(new URL(entry.name, folder));
      for (
        const match of source.matchAll(
          /from\s+["'](agents(?:\/[^"']*)?)["']/g,
        )
      ) {
        found.add(match[1]);
      }
    }
  }
  return [...found].sort();
}

Deno.test("the recorded agents imports match the app sources", async () => {
  const source = await importedSubpaths();
  const recorded = AGENT_IMPORTS.filter((subpath) => subpath !== "agents")
    .toSorted();
  assertEquals(recorded, source);
});

const CHECK = new URL("./check_drift.ts", import.meta.url).pathname;

Deno.test("the command line rejects unknown modes", async () => {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-prompt", "--allow-read", CHECK, "compare"],
    env: { NO_COLOR: "1" },
  }).output();
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  assertEquals([code, decode(stdout)], [1, ""]);
  assertMatch(decode(stderr), /^Spec check failed: Usage: /);
});
