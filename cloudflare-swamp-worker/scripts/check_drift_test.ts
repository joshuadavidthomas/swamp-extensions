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
  APP_PACKAGES,
  fetchLatest,
  IMAGE_PACKAGES,
  isBehind,
  type Latest,
  latestUrl,
  parseVersion,
  type Pinned,
  readPinned,
  report,
  run,
} from "./check_drift.ts";

function manifest(name: string, version: string): JsonObject {
  return { name, version };
}

function dockerfile(): string {
  const checksum = "a".repeat(64);
  return `FROM scratch AS codex-arm64
ADD --checksum=sha256:${checksum} https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-arm64.tgz /codex.tgz
FROM scratch AS codex-amd64
ADD --checksum=sha256:${checksum} https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz /codex.tgz
FROM scratch AS claude-arm64
ADD --checksum=sha256:${checksum} https://downloads.claude.ai/claude-code-releases/2.1.352/linux-arm64/claude /claude
FROM scratch AS claude-amd64
ADD --checksum=sha256:${checksum} https://downloads.claude.ai/claude-code-releases/2.1.352/linux-x64/claude /claude
FROM swamp
ENV CODEX_VERSION=0.179.0 CLAUDE_VERSION=2.1.352
`;
}

function wrangler(codex = "0.179.0", claude = "2.1.352"): string {
  return JSON.stringify({
    vars: { CODEX_VERSION: codex, CLAUDE_VERSION: claude },
  });
}

function lock(versions: Record<string, string>): string {
  return JSON.stringify({
    packages: {
      "": {},
      ...Object.fromEntries(
        Object.entries(versions).map(([name, version]) => [
          `node_modules/${name}`,
          { version },
        ]),
      ),
    },
  });
}

function locked() {
  return {
    wrangler: "4.176.0",
    "@cloudflare/workers-types": "5.20261216.1",
  };
}

function fakeRead(overrides: Record<string, string> = {}) {
  const files = new Map<string, string>([
    ["image/Dockerfile", dockerfile()],
    ["app/wrangler.json", wrangler()],
    ["app/package-lock.json", lock(locked())],
    ...Object.entries(overrides),
  ]);
  return (path: string) => {
    const text = files.get(path);
    if (text === undefined) {
      return Promise.reject(new Error(`no fake file ${path}`));
    }
    return Promise.resolve(text);
  };
}

function pinned(): Pinned {
  return {
    image: new Map([
      ["@openai/codex", "0.179.0"],
      ["@anthropic-ai/claude-code", "2.1.352"],
    ]),
    app: new Map([
      ["wrangler", "4.176.0"],
      ["@cloudflare/workers-types", "5.20261216.1"],
    ]),
  };
}

function latest(): Map<string, Latest> {
  const versions: Array<[string, string]> = [
    ["@openai/codex", "0.179.0"],
    ["@anthropic-ai/claude-code", "2.1.352"],
    ["wrangler", "4.176.0"],
    ["@cloudflare/workers-types", "5.20261216.1"],
  ];
  return new Map(
    versions.map(([name, version]) => [
      name,
      { version, manifest: manifest(name, version) },
    ]),
  );
}

Deno.test("the pinned versions are read from the image, Wrangler and lock file", async () => {
  const versions = await readPinned();
  for (const name of IMAGE_PACKAGES) {
    assertMatch(versions.image.get(name) ?? "", /^\d+\.\d+\.\d+$/);
  }
  for (const name of APP_PACKAGES) {
    assertMatch(versions.app.get(name) ?? "", /^\d+\.\d+\.\d+$/);
  }
  assertEquals(await readPinned(fakeRead()), pinned());
});

Deno.test("Dockerfile ENV, Dockerfile URLs and wrangler.json must agree", async () => {
  await assertRejects(
    () => readPinned(fakeRead({ "app/wrangler.json": wrangler("0.180.0") })),
    Error,
    "app/wrangler.json CODEX_VERSION",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({ "app/wrangler.json": wrangler("0.179.0", "2.1.353") }),
      ),
    Error,
    "app/wrangler.json CLAUDE_VERSION",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(
            "ENV CODEX_VERSION=0.179.0",
            "ENV CODEX_VERSION=0.180.0",
          ),
        }),
      ),
    Error,
    "ENV CODEX_VERSION",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(
            "ENV CODEX_VERSION=0.179.0 CLAUDE_VERSION=2.1.352",
            "ENV CODEX_VERSION=0.179.0 CLAUDE_VERSION=2.1.353",
          ),
        }),
      ),
    Error,
    "ENV CLAUDE_VERSION",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(
            "codex-0.179.0-linux-x64.tgz",
            "codex-0.180.0-linux-x64.tgz",
          ),
        }),
      ),
    Error,
    "fetches Codex",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(
            "claude-code-releases/2.1.352/linux-x64",
            "claude-code-releases/2.1.353/linux-x64",
          ),
        }),
      ),
    Error,
    "fetches Claude Code",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(
            "ADD --checksum=sha256:",
            "ADD ",
          ),
        }),
      ),
    Error,
    "sha256 checksum",
  );
  await assertRejects(
    () =>
      readPinned(
        fakeRead({
          "image/Dockerfile": dockerfile().replace(/^ENV .*\n/m, ""),
        }),
      ),
    Error,
    "no ENV",
  );
});

Deno.test("versions compare numerically and reject non-stable versions", async () => {
  assert(isBehind("0.178.0", "0.179.0"));
  assert(isBehind("2.1.345", "2.1.352"));
  assert(isBehind("4.175.0", "4.176.0"));
  assert(isBehind("5.20261215.9", "5.20261216.1"));
  assertEquals(isBehind("0.179.0", "0.179.0"), false);
  assertEquals(isBehind("2.0.0", "1.9.9"), false);
  for (const version of ["latest", "0.179.0-beta.1", "0.179"]) {
    await assertRejects(
      () => Promise.resolve().then(() => parseVersion(version)),
      Error,
      "not a stable npm version",
    );
  }
});

Deno.test("matching versions are not drift", () => {
  assertEquals(report(pinned(), latest()), null);
});

Deno.test("every package behind is reported with pinned and latest versions", () => {
  const current = latest();
  current.set("@openai/codex", {
    version: "0.180.0",
    manifest: manifest("@openai/codex", "0.180.0"),
  });
  current.set("@anthropic-ai/claude-code", {
    version: "2.1.355",
    manifest: manifest("@anthropic-ai/claude-code", "2.1.355"),
  });
  current.set("wrangler", {
    version: "4.177.0",
    manifest: manifest("wrangler", "4.177.0"),
  });
  current.set("@cloudflare/workers-types", {
    version: "5.20261217.1",
    manifest: manifest("@cloudflare/workers-types", "5.20261217.1"),
  });
  const body = report(pinned(), current) ?? "";
  for (
    const line of [
      `- \`${
        inert("@openai/codex")
      }\` (image): pinned \`0.179.0\`, latest \`0.180.0\``,
      `- \`${
        inert("@anthropic-ai/claude-code")
      }\` (image): pinned \`2.1.352\`, latest \`2.1.355\``,
      "- `wrangler` (app): pinned `4.176.0`, latest `4.177.0`",
      `- \`${
        inert("@cloudflare/workers-types")
      }\` (app): pinned \`5.20261216.1\`, latest \`5.20261217.1\``,
      "app/wrangler.json",
      "image/Dockerfile",
      "deno task pack",
    ]
  ) assertStringIncludes(body, line);
});

Deno.test("only packages that are behind are reported", () => {
  const current = latest();
  current.set("wrangler", {
    version: "4.177.0",
    manifest: manifest("wrangler", "4.177.0"),
  });
  const body = report(pinned(), current) ?? "";
  assertStringIncludes(body, "- `wrangler` (app): pinned `4.176.0`");
  assert(!body.includes("`@openai/codex` (image)"));
  assert(!body.includes("`@cloudflare/workers-types` (app)"));
});

Deno.test("fetchLatest reads each latest manifest from the registry", async () => {
  const requested: string[] = [];
  const fetcher = (url: string) => {
    requested.push(url);
    const name = url.replace("https://registry.npmjs.org/", "").replace(
      "/latest",
      "",
    );
    return Promise.resolve(Response.json(manifest(name, "1.2.3")));
  };
  const found = await fetchLatest(fetcher, 0);
  assertEquals(
    requested.sort(),
    [
      "@openai/codex",
      "@anthropic-ai/claude-code",
      "wrangler",
      "@cloudflare/workers-types",
    ].map(latestUrl).sort(),
  );
  assertEquals(found.get("wrangler")?.version, "1.2.3");
});

Deno.test("a failed fetch or bad manifest rejects", async (t) => {
  const nameOf = (url: string) =>
    url.replace("https://registry.npmjs.org/", "").replace("/latest", "");
  const cases: [string, (url: string) => Response, string][] = [
    ["missing", () => new Response("", { status: 404 }), "404"],
    ["down", () => new Response("", { status: 503 }), "503"],
    ["HTML", () => new Response("<html>"), "not valid JSON"],
    [
      "wrong name",
      () => Response.json(manifest("other", "1.2.3")),
      "describes",
    ],
    [
      "no version",
      (url) => Response.json({ name: nameOf(url) }),
      "no version",
    ],
    [
      "prerelease",
      (url) => Response.json(manifest(nameOf(url), "1.2.3-beta.1")),
      "not a stable npm version",
    ],
  ];
  for (const [name, respond, message] of cases) {
    await t.step(name, async () => {
      await assertRejects(
        () => fetchLatest((url) => Promise.resolve(respond(url)), 0),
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
    version: "0.180.0",
    manifest: manifest("@openai/codex", "0.180.0"),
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
