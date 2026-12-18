// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import { type JsonObject } from "../../scripts/spec_report.ts";
import {
  AGENT_IMPORTS,
  APP_PACKAGES,
  COMPUTERD_IMAGE,
  computerdOf,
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
      ["@cloudflare/computer", "0.11.6"],
      ["cf", "1.2.0"],
      ["@cloudflare/vite-plugin", "2.2.0"],
      ["@cloudflare/workers-types", "5.20261216.1"],
    ]),
    computerd: "0.11.6",
  };
}

function latest(): Map<string, Latest> {
  const versions: Array<[string, string]> = [
    ["agents", "0.37.1"],
    ["@cloudflare/computer", "0.11.6"],
    ["cf", "1.2.0"],
    ["@cloudflare/vite-plugin", "2.2.0"],
    ["@cloudflare/workers-types", "5.20261216.1"],
  ];
  return new Map(
    versions.map(([name, version]) => [
      name,
      { version, manifest: manifest(name, version) },
    ]),
  );
}

Deno.test("the pinned versions and computerd image tag are read from the app", async () => {
  const versions = await readPinned();
  for (const name of APP_PACKAGES) {
    assertMatch(versions.app.get(name) ?? "", /^\d+\.\d+\.\d+$/);
  }
  assertMatch(versions.computerd ?? "", /^\d+\.\d+\.\d+$/);
  assertEquals(versions.computerd, versions.app.get("@cloudflare/computer"));
});

Deno.test("computerdOf reads the image tag and refuses a missing image", async () => {
  assertEquals(
    computerdOf(`FROM ${COMPUTERD_IMAGE}:0.11.6 AS computerd\n`),
    "0.11.6",
  );
  for (const dockerfile of ["FROM debian:trixie-slim\n", ""]) {
    await assertRejects(
      () => Promise.resolve().then(() => computerdOf(dockerfile)),
      Error,
      "has no FROM",
    );
  }
});

Deno.test("versions compare numerically and reject non-stable versions", async () => {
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

Deno.test("matching versions, image tag, and exports are not drift", () => {
  assertEquals(report(pinned(), latest()), null);
});

Deno.test("a computerd image tag that differs from the package is drift", async () => {
  const current = { ...pinned(), computerd: "0.11.5" };
  const body = report(current, latest()) ?? "";
  assertStringIncludes(body, "## computerd image differs");
  assertStringIncludes(body, `${COMPUTERD_IMAGE}:0.11.5`);
  assertStringIncludes(body, "`@cloudflare/computer` is pinned at `0.11.6`");
  assertStringIncludes(body, "app/container/Dockerfile");
  assertEquals(
    await run(
      () => Promise.resolve(current),
      () => Promise.resolve(latest()),
      () => {},
    ),
    10,
  );
});

Deno.test("every package behind is reported with pinned and latest versions", () => {
  const current = latest();
  current.set("agents", {
    version: "0.38.0",
    manifest: manifest("agents", "0.38.0"),
  });
  current.set("cf", {
    version: "1.3.0",
    manifest: manifest("cf", "1.3.0"),
  });
  const body = report(pinned(), current) ?? "";
  for (
    const line of [
      "- `agents`: pinned `0.37.1`, latest `0.38.0`",
      "- `cf`: pinned `1.2.0`, latest `1.3.0`",
      "deno task pack",
    ]
  ) assertStringIncludes(body, line);
  assertEquals(
    body.split("\n").filter((line) => line.startsWith("- `agents`")).length,
    1,
  );
  assert(!body.includes("workers-types`:"));
});

Deno.test("a removed agents export is drift", () => {
  const current = latest();
  const kept = AGENT_IMPORTS.filter((subpath) => subpath !== "agents/tasks");
  current.set("agents", {
    version: "0.38.0",
    manifest: manifest("agents", "0.38.0", exportsMap(kept)),
  });
  const body = report(pinned(), current) ?? "";
  assertStringIncludes(body, "## Exports no longer offered");
  assertStringIncludes(body, "`0.38.0`");
  assertStringIncludes(body, "- `agents/tasks`");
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
      "agents/harness/pi",
    ]),
    [],
  );
  assertEquals(
    missingExports({ "./other/*": "./dist/other/*.js" }, [
      "agents/harness/pi",
    ]),
    ["agents/harness/pi"],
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
      "cf",
      "@cloudflare/vite-plugin",
      "@cloudflare/workers-types",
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
  behind.set("cf", {
    version: "1.3.0",
    manifest: manifest("cf", "1.3.0"),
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
  for (const folder of [new URL("../app/src/", import.meta.url)]) {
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
