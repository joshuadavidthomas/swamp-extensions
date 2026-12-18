// SPDX-License-Identifier: MIT
/** Sending checkouts to a repo as one commit. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import {
  ArtifactsError,
  CheckoutError,
  GitError,
  MismatchError,
  NotFoundError,
} from "./_lib/errors.ts";
import type { JsonRecord } from "./_lib/schemas.ts";
import {
  call,
  FakeCloudflare,
  git,
  inventory,
  Store,
  Workshop,
  write,
} from "./_lib/test_support.ts";

/** A fake Cloudflare with the repo `app`, a folder, and Swamp's data. */
class World implements AsyncDisposable {
  readonly store = new Store();
  #clones = 0;

  private constructor(
    readonly cloud: FakeCloudflare,
    readonly shop: Workshop,
  ) {}

  static async open(): Promise<World> {
    const world = new World(
      await FakeCloudflare.start(),
      await Workshop.open(),
    );
    await world.cloud.addRepo("app");
    return world;
  }

  /** Send a checkout, and prove that this did not change it. */
  // deno-lint-ignore no-explicit-any
  async send(path: string, args: JsonRecord = {}): Promise<any> {
    const before = await inventory(path);
    try {
      return await call(this.store, "sendCheckout", {
        repo: "app",
        path,
        ...args,
      });
    } finally {
      assertEquals(await inventory(path), before);
      const active = this.cloud.tokens("app")
        .filter(({ state }) => state === "active");
      assertEquals(active, []);
    }
  }

  /** Clone the pushed commit from the fake remote, as an agent would. */
  async clone(snapshot: { branch: string; commit: string }): Promise<string> {
    const dir = `${this.shop.dir}/agent-${++this.#clones}`;
    const { dir: remote } = this.cloud.repos.get("app")!;
    await git(this.shop.dir, [
      "clone",
      "-q",
      "-b",
      snapshot.branch,
      remote,
      dir,
    ]);
    assertEquals(await git(dir, ["rev-parse", "HEAD"]), snapshot.commit);
    return dir;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.cloud[Symbol.asyncDispose]();
    await this.shop[Symbol.asyncDispose]();
  }
}

const files = (dir: string) => inventory(dir, false);
const bytes = (size: number) => {
  const result = new Uint8Array(size);
  for (let at = 0; at < size; at += 65_536) {
    crypto.getRandomValues(result.subarray(at, at + 65_536));
  }
  return result;
};

Deno.test("the files on disk go out as one root commit", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({
    ".gitignore": "*.log\nbuild/\n",
    "tracked.txt": "committed\n",
    "edit.txt": "old\n",
    "staged.txt": "before\n",
    "deleted.txt": "gone\n",
    "old name.txt": "a\nb\n",
    "run.sh": "#!/bin/sh\n",
  });
  await write(dir, {
    "edit.txt": "edited on disk\n",
    "staged.txt": "staged first\n",
    "deleted.txt": null,
    "untracked/deep/é ü.txt": "unicode\n",
    'odd "quoted"\tname\n.txt': "odd\n",
    "ignored.log": "ignored\n",
    "build/out": "ignored\n",
  });
  await git(dir, ["add", "staged.txt"]);
  await write(dir, { "staged.txt": "then edited on disk\n" });
  await Deno.chmod(`${dir}/run.sh`, 0o755);
  await Deno.symlink("edit.txt", `${dir}/link`);
  await Deno.symlink("/nowhere/at all", `${dir}/broken-link`);

  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, [
    "broken-link",
    "link",
    'odd "quoted"\tname\n.txt',
    "untracked/deep/é ü.txt",
    ".gitignore",
    "edit.txt",
    "old name.txt",
    "run.sh",
    "staged.txt",
    "tracked.txt",
  ]);
  assertEquals(snapshot.count, snapshot.files.length);
  assertEquals(snapshot.branch, "main");
  assertEquals(snapshot.resultBranch, `result/${snapshot.commit.slice(0, 12)}`);
  assertEquals(snapshot.remote, world.cloud.repos.get("app")!.info.remote);

  const agent = await world.clone(snapshot);
  assertEquals(
    await files(agent),
    Object.fromEntries(
      Object.entries(await files(dir)).filter(([path]) =>
        snapshot.files.includes(path)
      ),
    ),
  );
  assertEquals(
    await git(agent, ["show", "HEAD:staged.txt"]),
    "then edited on disk",
  );
  await assertRejects(
    () => Deno.stat(`${agent}/deleted.txt`),
    Deno.errors.NotFound,
  );
  await assertRejects(
    () => Deno.stat(`${agent}/ignored.log`),
    Deno.errors.NotFound,
  );
  await assertRejects(
    () => Deno.stat(`${agent}/build/out`),
    Deno.errors.NotFound,
  );

  const remote = world.cloud.repos.get("app")!.dir;
  const log = await git(remote, ["log", "--all", "--format=%an %ae %P|%s"]);
  assertEquals(log, "Swamp swamp@localhost |Snapshot of a checkout");
  assertEquals(
    await git(remote, ["rev-list", "--parents", "-n", "1", "main"]),
    snapshot.commit,
  );
  const objects = await git(remote, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objecttype)",
  ]);
  assert(
    objects.split("\n").every((type) =>
      ["blob", "commit", "tree"].includes(type)
    ),
    objects,
  );
});

Deno.test("ignored files and deleted tracked files are left out", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({
    ".gitignore": "*.log\n",
    "a.txt": "a\n",
    "one.txt": "one\n",
    "two.txt": "two\n",
  });
  await write(dir, { "ignored.log": "ignored\n" });
  await Deno.remove(`${dir}/one.txt`);
  await git(dir, ["rm", "-q", "two.txt"]);
  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, [".gitignore", "a.txt"]);
  const agent = await world.clone(snapshot);
  assertEquals(Object.keys(await files(agent)).toSorted(), [
    ".gitignore",
    "a.txt",
  ]);
});

Deno.test("files that look like secrets are refused unless allowed", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({
    "a.txt": "a\n",
    "server.key": "k\n",
  });
  await write(dir, { "config/.env": "KEY=1\n", ".env.example": "KEY=\n" });
  const direct = () =>
    call(world.store, "sendCheckout", { repo: "app", path: dir });
  const error = await assertRejects(direct, CheckoutError);
  assertStringIncludes(error.message, '"config/.env"');
  assertStringIncludes(error.message, '"server.key"');
  assertEquals(world.cloud.seen(/git-receive-pack|POST/).length, 0);

  const snapshot = await world.send(dir, {
    exclude: ["./config/"],
    allowSecretFiles: ["server.key"],
  });
  assertEquals(snapshot.files, [".env.example", "a.txt", "server.key"]);
  assertEquals(snapshot.excluded, ["config/.env"]);
  assertEquals(snapshot.allowedSecretFiles, ["server.key"]);
});

Deno.test("excluded files are left out", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n", "big/x": "x\n" });
  const snapshot = await world.send(dir, { exclude: ["big"] });
  assertEquals([snapshot.files, snapshot.excluded], [["a.txt"], ["big/x"]]);
  const agent = await world.clone(snapshot);
  assertEquals(Object.keys(await files(agent)), ["a.txt"]);
});

Deno.test("a nested repository is not sent", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await git(dir, ["init", "-q", "nested"]);
  await write(dir, { "nested/secret.txt": "x\n" });
  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, ["a.txt"]);
  const agent = await world.clone(snapshot);
  assertEquals(Object.keys(await files(agent)), ["a.txt"]);
});

Deno.test("what Artifacts would refuse is refused before anything is sent", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const send = () =>
    call(world.store, "sendCheckout", { repo: "app", path: dir });
  await Deno.writeFile(`${dir}/big.bin`, new Uint8Array());
  await Deno.truncate(`${dir}/big.bin`, 33_554_433);
  await assertRejects(send, CheckoutError, '"big.bin"');

  await Deno.remove(`${dir}/big.bin`);
  for (const name of ["1", "2", "3"]) {
    await write(dir, { [name]: bytes(24_000_000) });
  }
  await assertRejects(send, CheckoutError, "when packed");

  for (const name of ["1", "2", "3"]) await write(dir, { [name]: null });
  // One file under enough unique folders exceeds the object limit.
  for (let group = 0; group < 200; group++) {
    const name = String.fromCharCode(97 + group % 26) +
      String.fromCharCode(97 + Math.floor(group / 26));
    const nested = Array.from({ length: 250 }, () => name).join("/");
    const folder = `p${group}/${nested}`;
    await Deno.mkdir(`${dir}/${folder}`, { recursive: true });
    await Deno.writeTextFile(`${dir}/${folder}/file.txt`, "x\n");
  }
  await assertRejects(send, CheckoutError, "Git objects");
  assertEquals(world.cloud.seen(/git-receive-pack|POST/).length, 0);
  assertEquals(
    world.cloud.tokens("app").filter(({ state }) => state === "active"),
    [],
  );
  await Deno.remove(dir, { recursive: true });
  await Deno.mkdir(dir);
});

Deno.test("a repository without commits can be sent, even without files", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout();
  const snapshot = await world.send(dir);
  assertEquals([snapshot.files, snapshot.count], [[], 0]);
  const agent = await world.clone(snapshot);
  assertEquals(await files(agent), {});
});

Deno.test("only the top folder of a Git checkout can be sent", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "sub/a.txt": "a\n" });
  const plain = `${world.shop.dir}/plain`;
  await Deno.mkdir(plain);
  const other = `${world.shop.dir}/sha256`;
  await git(world.shop.dir, ["init", "-q", "--object-format=sha256", other]);
  const bare = `${world.shop.dir}/bare`;
  await git(world.shop.dir, ["init", "-q", "--bare", bare]);
  const refuse = (path: string, message: string) =>
    assertRejects(
      () => call(world.store, "sendCheckout", { repo: "app", path }),
      ArtifactsError,
      message,
    );
  await refuse(`${dir}/sub`, "Give the checkout's top folder");
  await refuse("checkout", "must be absolute");
  await refuse(`${dir}/gone`, "There is no directory");
  await refuse(plain, "not a git repository");
  await refuse(bare, "work tree");
  await refuse(other, "supports only sha1");
});

Deno.test("sending needs a repo that exists and can be written", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await assertRejects(
    () => world.send(dir, { repo: "gone" }),
    NotFoundError,
  );
  await world.cloud.addRepo("app", { read_only: true });
  await assertRejects(() => world.send(dir), MismatchError, "read-only");
  await world.cloud.addRepo("app");
  await world.send(dir);
});

Deno.test("tokens stay out of arguments, files, errors, and logs", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const path = Deno.env.get("PATH")!;
  const bin = `${world.shop.dir}/bin`;
  const log = `${world.shop.dir}/git.log`;
  await Deno.mkdir(bin);
  // Records the arguments, and looks for tokens in everything written so far.
  await Deno.writeTextFile(
    `${bin}/git`,
    `#!/bin/sh
printf '%s ' "$@" | tr '\\n' ' ' >> ${log}; echo >> ${log}
PATH='${path}' git "$@"
code=$?
grep -rlE 'art_v2|cf-api-token' "$TMPDIR" ${dir} >> ${log}
exit $code
`,
  );
  await Deno.chmod(`${bin}/git`, 0o755);
  Deno.env.set("PATH", `${bin}:${path}`);
  try {
    await world.send(dir);
    world.cloud.fail(
      /info\/refs/,
      ({ authorization }) =>
        new Response(`no ${authorization}`, {
          status: 403,
          headers: { "Content-Type": "text/plain" },
        }),
    );
    const error = await assertRejects(() => world.send(dir), GitError);
    assertStringIncludes(error.message, "[redacted]");
    const seen = [
      await Deno.readTextFile(log),
      error.message,
      error.stderr,
      ...world.store.logs,
      JSON.stringify([...world.store.records.values()]),
    ].join("\n");
    assertStringIncludes(seen, "push --quiet");
    assert(world.cloud.secrets.length >= 2);
    assert(!/art_v2|cf-api-token/.test(seen), seen);
  } finally {
    Deno.env.set("PATH", path);
  }
});

Deno.test("a push is tried again when the server is busy", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  world.cloud.fail(/info\/refs/, () => new Response("busy", { status: 503 }));
  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, ["a.txt"]);
  assertEquals(world.cloud.seen(/info\/refs/).length >= 2, true);
});

Deno.test("a cancelled or late push stops, and its token is revoked", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const hang = () =>
    new Promise<undefined>((done) => setTimeout(() => done(undefined), 6_000));
  const stopped = async (run: () => Promise<unknown>) => {
    world.cloud.fail(/info\/refs/, hang);
    const started = Date.now();
    const error = await run().then(() => undefined, (error) => error);
    assert(Date.now() - started < 5_000, "it took too long");
    const active = world.cloud.tokens("app")
      .filter(({ state }) => state === "active");
    assertEquals(active, []);
    const { stdout } = await new Deno.Command("ps", { args: ["-axo", "args="] })
      .output();
    const running = new TextDecoder().decode(stdout).split("\n")
      .filter((line) => line.includes(`${world.cloud.url}/git`));
    assertEquals(running, []);
    return error;
  };
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error("cancelled")), 1_500);
  const cancelled = await stopped(() =>
    call(world.store, "sendCheckout", { repo: "app", path: dir }, abort.signal)
  );
  assertEquals(cancelled.message, "cancelled");
  const late = await stopped(() => world.send(dir, { timeoutMs: 2_000 }));
  assertEquals(late.message, "It did not finish in 2000 ms.");
});
