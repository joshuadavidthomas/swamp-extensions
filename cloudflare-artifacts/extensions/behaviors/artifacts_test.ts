// SPDX-License-Identifier: MIT
/** Repos, tokens, credentials, and arguments. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import {
  ArtifactsError,
  AuthError,
  MismatchError,
  NotFoundError,
  RefusedError,
  UnavailableError,
} from "./_lib/errors.ts";
import type { JsonRecord } from "./_lib/schemas.ts";
import {
  API_TOKEN,
  call,
  failure,
  FakeCloudflare,
  Store,
} from "./_lib/test_support.ts";

const REPOS = "/accounts/acct/artifacts/namespaces/default/repos";

Deno.test("createRepo creates a repo, and adopts it the second time", async () => {
  await using cloud = await FakeCloudflare.start();
  const store = new Store();
  const args = { repo: "app", description: "x", defaultBranch: "trunk" };
  const first = await call(store, "createRepo", args);
  const { checkedAt: _, id, ...rest } = first;
  assertEquals(rest, {
    repo: "app",
    remote: `${cloud.url}/git/default/app.git`,
    defaultBranch: "trunk",
    description: "x",
    exists: true,
    created: true,
  });
  const second = await call(store, "createRepo", args);
  assertEquals([second.created, second.id], [false, id]);
  assertEquals(cloud.repos.size, 1);
});

Deno.test("createRepo drops the token that Cloudflare makes with a repo", async () => {
  await using cloud = await FakeCloudflare.start();
  const store = new Store();
  await call(store, "createRepo", { repo: "app" });
  const [secret] = cloud.secrets;
  const kept = JSON.stringify([...store.records.values(), store.logs]);
  assert(secret && !kept.includes(secret.split("?")[0]));
});

Deno.test("createRepo refuses to adopt a repo with another default branch", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  await assertRejects(
    () =>
      call(new Store(), "createRepo", { repo: "app", defaultBranch: "trunk" }),
    MismatchError,
    'default branch "main" instead of "trunk"',
  );
});

Deno.test("createRepo does not let a new namespace lose its jurisdiction", async () => {
  await using cloud = await FakeCloudflare.start();
  const create = (jurisdiction?: string) =>
    call(new Store({ jurisdiction }), "createRepo", { repo: "app" });
  cloud.jurisdiction = undefined;
  await assertRejects(() => create("eu"), NotFoundError, "Run the create");
  cloud.jurisdiction = "us";
  await assertRejects(() => create("eu"), MismatchError, '"us", not "eu"');
  assertEquals(cloud.seen(/^POST/).length, 0);
  cloud.jurisdiction = "eu";
  assert((await create("eu")).created);
});

Deno.test("getRepo records what is there and what is not", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app", { last_push_at: "2026-02-03T00:00:00Z" });
  const store = new Store();
  const found = await call(store, "getRepo", { repo: "app" });
  assertEquals([found.exists, found.lastPushAt], [
    true,
    "2026-02-03T00:00:00Z",
  ]);
  await assertRejects(
    () => call(store, "getRepo", { repo: "gone" }),
    NotFoundError,
    'no repo "gone"',
  );
  assertEquals(store.records.get("repo-gone")?.exists, false);
  const missing = await call(store, "getRepo", {
    repo: "gone",
    allowMissing: true,
  });
  assertEquals(missing.exists, false);
});

Deno.test("listRepos reads every page", async () => {
  await using cloud = await FakeCloudflare.start();
  cloud.pageSize = 2;
  for (const name of ["a1", "a2", "b1", "a3"]) await cloud.addRepo(name);
  const store = new Store();
  const all = await call(store, "listRepos", {});
  assertEquals([all.count, all.truncated], [4, false]);
  const some = await call(store, "listRepos", { search: "a" });
  assertEquals(some.repos.map(({ repo }: { repo: string }) => repo), [
    "a1",
    "a2",
    "a3",
  ]);
});

Deno.test("deleteRepo deletes only the repo that was recorded", async () => {
  await using cloud = await FakeCloudflare.start();
  const store = new Store();
  await cloud.addRepo("app");
  await assertRejects(
    () => call(store, "deleteRepo", { repo: "app" }),
    MismatchError,
    "Nothing is recorded",
  );
  await call(store, "getRepo", { repo: "app" });
  await cloud.addRepo("app");
  await assertRejects(
    () => call(store, "deleteRepo", { repo: "app" }),
    MismatchError,
    "not the recorded one",
  );
  assertEquals(cloud.seen(/^DELETE/).length, 0);

  const { id } = await call(store, "getRepo", { repo: "app" });
  const first = await call(store, "deleteRepo", { repo: "app" });
  assertEquals([first.exists, first.deleted, first.id], [false, true, id]);
  const second = await call(store, "deleteRepo", { repo: "app" });
  assertEquals([second.exists, second.deleted], [false, false]);
});

Deno.test("deleteRepo takes the expected id as an argument", async () => {
  await using cloud = await FakeCloudflare.start();
  const { info: { id } } = await cloud.addRepo("app");
  const store = new Store();
  await assertRejects(
    () => call(store, "deleteRepo", { repo: "app", id: "other" }),
    MismatchError,
  );
  assert((await call(store, "deleteRepo", { repo: "app", id })).deleted);
});

Deno.test("createToken records a token with the asked scope and life", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  const store = new Store();
  const args = { repo: "app", scope: "write", ttlSeconds: 900 };
  const record = await call(store, "createToken", args);
  const [token] = cloud.tokens("app");
  assertEquals([token.scope, token.ttl], ["write", 900]);
  assertEquals([record.token, record.id], [token.plaintext, token.id]);
  assert(store.records.has("token-app-write"));
  assertEquals(
    (await call(store, "createToken", { repo: "app" })).scope,
    "read",
  );
  await assertRejects(
    () => call(store, "createToken", { repo: "gone" }),
    NotFoundError,
  );
});

Deno.test("createToken revokes a token that could not be stored", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  const store = new Store();
  store.broken = true;
  await assertRejects(
    () => call(store, "createToken", { repo: "app" }),
    Error,
    "The disk is full",
  );
  assertEquals(cloud.tokens("app").map(({ state }) => state), ["revoked"]);
});

Deno.test("revokeTokens revokes all tokens or those of one scope", async () => {
  await using cloud = await FakeCloudflare.start();
  cloud.pageSize = 2;
  await cloud.addRepo("app");
  const store = new Store();
  for (const scope of ["read", "write", "read", "write", "read"]) {
    await call(store, "createToken", { repo: "app", scope });
  }
  const reads = await call(store, "revokeTokens", {
    repo: "app",
    scope: "read",
  });
  assertEquals(reads.count, 3);
  assertEquals((await call(store, "revokeTokens", { repo: "app" })).count, 2);
  assertEquals((await call(store, "revokeTokens", { repo: "app" })).count, 0);
  assertEquals((await call(store, "revokeTokens", { repo: "gone" })).count, 0);
});

Deno.test("revokeTokens waits until Cloudflare knows a new token", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  const store = new Store();
  await call(store, "createToken", { repo: "app" });
  cloud.fail(/^DELETE .*tokens/, () => failure(404, 10200));
  assertEquals((await call(store, "revokeTokens", { repo: "app" })).count, 1);

  await call(store, "createToken", { repo: "app" });
  cloud.fail(/^DELETE .*tokens/, () => failure(404, 10200), 3);
  await assertRejects(
    () => call(store, "revokeTokens", { repo: "app" }),
    ArtifactsError,
    "Run revokeTokens again",
  );
});

Deno.test("requests are repeated while Cloudflare is busy", async () => {
  await using cloud = await FakeCloudflare.start();
  const soon = { "Retry-After": "0" };
  cloud.fail(/^POST/, () => failure(429, 10403, "slow down", soon));
  cloud.fail(/^POST/, () => failure(409, 10306, "activating", soon));
  cloud.fail(
    /^POST/,
    () => new Response("<html>", { status: 502, headers: soon }),
  );
  assert((await call(new Store(), "createRepo", { repo: "app" })).created);
  assertEquals(cloud.seen(/^POST/).length, 4);

  cloud.fail(/^GET/, () => failure(503, 10401, "busy", soon), 5);
  await assertRejects(
    () => call(new Store(), "getRepo", { repo: "app" }),
    UnavailableError,
    "busy (10401)",
  );
});

Deno.test("a refusal is not repeated, and does not show credentials", async () => {
  await using cloud = await FakeCloudflare.start();
  const get = () => call(new Store(), "getRepo", { repo: "app" });
  cloud.fail(/^GET/, () => failure(400, 10101, `bad\n${API_TOKEN}`));
  const error = await assertRejects(get, RefusedError);
  assertEquals(
    error.message,
    "Cloudflare refused (400): bad [redacted] (10101)",
  );
  cloud.fail(/^GET/, () => failure(403, 10004, "denied"));
  await assertRejects(get, AuthError, "denied (10004) They need");
  assertEquals(cloud.calls.length, 2);
});

Deno.test("replies that are not Cloudflare's are refused", async () => {
  await using cloud = await FakeCloudflare.start();
  const { info } = await cloud.addRepo("app");
  const get = () => call(new Store(), "getRepo", { repo: "app" });
  const answer = (result: JsonRecord) =>
    Response.json({ success: true, errors: [], messages: [], result });
  const replies = [
    () => new Response("<html>"),
    () => answer({ ...info, id: 7 }),
    () => answer({ ...info, remote: "ext::sh -c touch% /tmp/x" }),
    () => answer({ ...info, remote: "--upload-pack=x" }),
    () => answer({ ...info, remote: "http://example.com/x.git" }),
    () => answer({ ...info, remote: "https://u:p@example.com/x.git" }),
    () => Response.redirect(`${cloud.url}/elsewhere`),
  ];
  for (const reply of replies) {
    cloud.fail(/^GET/, reply);
    await assertRejects(get, ArtifactsError, "not what the Artifacts API");
  }
  cloud.fail(/^POST/, () =>
    answer({
      id: "0123456789abcdef",
      plaintext: "x\r\nEvil: 1",
      scope: "read",
      expires_at: "",
    }));
  await assertRejects(
    () => call(new Store(), "createToken", { repo: "app" }),
    ArtifactsError,
    "not what the Artifacts API",
  );
  assertEquals(cloud.seen(/elsewhere/).length, 0);
});

Deno.test("credentials come from the arguments, then the environment", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  const names = ["TOKEN", "KEY"].map((name) => `CLOUDFLARE_API_${name}`);
  const before = [...names, "CLOUDFLARE_EMAIL"].map((name) =>
    [name, Deno.env.get(name)] as const
  );
  try {
    for (const [name] of before) Deno.env.delete(name);
    const get = (globals: { apiToken: string | undefined }) =>
      call(new Store(globals), "getRepo", { repo: "app" });
    await assertRejects(() => get({ apiToken: undefined }), AuthError, "no Cl");
    Deno.env.set("CLOUDFLARE_API_TOKEN", API_TOKEN);
    assert((await get({ apiToken: undefined })).exists);
    await assertRejects(() => get({ apiToken: "wrong-token" }), AuthError);
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

Deno.test("the API address must not expose the credentials", async () => {
  await using _cloud = await FakeCloudflare.start();
  for (const url of ["http://example.com", "https://a:b@example.com", "x"]) {
    Deno.env.set("CLOUDFLARE_API_BASE_URL", url);
    await assertRejects(
      () => call(new Store(), "getRepo", { repo: "app" }),
      ArtifactsError,
      "CLOUDFLARE_API_BASE_URL",
    );
  }
});

Deno.test("a method needs a namespace and takes only its own arguments", async () => {
  await using cloud = await FakeCloudflare.start();
  await cloud.addRepo("app");
  await assertRejects(
    () => call(new Store({ namespace: undefined }), "listRepos", {}),
    ArtifactsError,
    "global argument namespace",
  );
  const error = await assertRejects(
    () => call(new Store(), "getRepo", { repo: "app", allowMising: true }),
    ArtifactsError,
  );
  assertStringIncludes(error.message, 'Unrecognized arguments: "allowMising"');
  await assertRejects(
    () => call(new Store(), "getRepo", { repo: "app", namespace: "other" }),
    ArtifactsError,
    'Unrecognized arguments: "namespace"',
  );
});

Deno.test("a cancelled method stops waiting", async () => {
  await using cloud = await FakeCloudflare.start();
  const later = { "Retry-After": "15" };
  cloud.fail(/^GET/, () => failure(503, 10401, "busy", later));
  const signal = AbortSignal.timeout(200);
  const started = Date.now();
  await assertRejects(
    () => call(new Store(), "getRepo", { repo: "app" }, signal),
    DOMException,
  );
  assert(Date.now() - started < 2_000);
  assertEquals(cloud.seen(new RegExp(`^GET .*${REPOS}`)).length, 1);
});
