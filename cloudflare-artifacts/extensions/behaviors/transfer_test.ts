// SPDX-License-Identifier: MIT
/** Sending real checkouts, and fetching what was made of them. */
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.14";
import {
  ArtifactsError,
  CheckoutError,
  GitError,
  MismatchError,
  NotFoundError,
  ResultError,
} from "./_lib/errors.ts";
import type { JsonRecord } from "./_lib/schemas.ts";
import {
  call,
  commitAll,
  FakeCloudflare,
  type Files,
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

  // deno-lint-ignore no-explicit-any
  fetch(args: JsonRecord = {}): Promise<any> {
    return call(this.store, "fetchResult", { repo: "app", ...args });
  }

  /** Clone what was sent, as an agent would. */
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

  /** Commit an agent's work and push it. */
  async push(dir: string, branch: string): Promise<string> {
    await commitAll(dir, "agent");
    await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    return await git(dir, ["rev-parse", "HEAD"]);
  }

  /** Let an agent change files, and fetch the result. */
  // deno-lint-ignore no-explicit-any
  async work(snapshot: any, files: Files): Promise<any> {
    const agent = await this.clone(snapshot);
    await write(agent, files);
    await this.push(agent, snapshot.resultBranch);
    return await this.fetch();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.cloud[Symbol.asyncDispose]();
    await this.shop[Symbol.asyncDispose]();
  }
}

const apply = (dir: string, patch: string) =>
  git(dir, ["apply", "-"], {}, patch);
const files = (dir: string) => inventory(dir, false);
const bytes = (size: number) => {
  const result = new Uint8Array(size);
  for (let at = 0; at < size; at += 65_536) {
    crypto.getRandomValues(result.subarray(at, at + 65_536));
  }
  return result;
};

/** A checkout with every kind of uncommitted change. */
async function dirtyCheckout(shop: Workshop): Promise<string> {
  const dir = await shop.checkout({
    ".gitignore": "*.log\nbuild/\n",
    "keep.txt": "keep\n",
    "edit.txt": "one\ntwo\nthree\n",
    "staged.txt": "before\n",
    "both.txt": "before\n",
    "delete.txt": "gone\n",
    "delete-staged.txt": "gone\n",
    "old name.txt": "a\nb\nc\nd\ne\nf\n",
    "tool.sh": "#!/bin/sh\n",
    "image.bin": bytes(2_000),
    "tracked.log": "tracked although ignored\n",
    "folder/becomes-file": "x\n",
  });
  await git(dir, ["add", "-f", "tracked.log"]);
  await commitAll(dir);
  await write(dir, { "keep.txt": "stashed\n" });
  await git(dir, ["stash", "-q"]);

  await write(dir, { "staged.txt": "staged\n", "both.txt": "staged\n" });
  await git(dir, ["add", "staged.txt", "both.txt"]);
  await git(dir, ["rm", "-q", "delete-staged.txt"]);
  await git(dir, ["mv", "old name.txt", "new name.txt"]);
  await write(dir, {
    "edit.txt": "one\n2\nthree\n",
    "both.txt": "then edited\n",
    "delete.txt": null,
    "image.bin": bytes(2_500),
    "tracked.log": "changed\n",
    "folder": null,
  });
  await write(dir, {
    "folder": "a file now\n",
    "untracked/deep/é ü.txt": "unicode\n",
    'odd "quoted"\tname\n.txt': "odd\n",
    "-rf": "dash\n",
    "ignored.log": "ignored\n",
    "build/out": "ignored\n",
  });
  await Deno.chmod(`${dir}/tool.sh`, 0o755);
  await Deno.symlink("edit.txt", `${dir}/link`);
  await Deno.symlink("/nowhere/at all", `${dir}/broken-link`);
  return dir;
}

Deno.test("a dirty checkout goes out, and the work on it comes back", async () => {
  await using world = await World.open();
  const dir = await dirtyCheckout(world.shop);
  const snapshot = await world.send(dir);

  const agent = await world.clone(snapshot);
  const sent = await files(dir);
  const ignored = ["ignored.log", "build/out"];
  for (const path of ignored) delete sent[path];
  assertEquals(await files(agent), sent);
  assertEquals(snapshot.files.toSorted(), Object.keys(sent).toSorted());
  assertEquals(snapshot.base, {
    commit: await git(dir, ["rev-parse", "HEAD"]),
    branch: "main",
  });
  const uncommitted = Object.fromEntries(
    snapshot.uncommitted.map((
      { path, ...change }: { path: string },
    ) => [path, change]),
  );
  assertEquals(uncommitted["edit.txt"], { status: "modified" });
  assertEquals(uncommitted["delete.txt"], { status: "deleted" });
  assertEquals(uncommitted["delete-staged.txt"], { status: "deleted" });
  assertEquals(uncommitted["new name.txt"], {
    status: "renamed",
    from: "old name.txt",
  });
  assertEquals(uncommitted["link"], { status: "added" });
  assertEquals(uncommitted["tool.sh"], { status: "modified" });
  assertEquals(uncommitted["keep.txt"], undefined);

  await write(agent, {
    "keep.txt": "changed by the agent\n",
    "edit.txt": "one\n2\nthree\nfour\n",
    "image.bin": bytes(3_000),
    "new.bin": bytes(50_000),
    "latin1.txt": new Uint8Array([0xe9, 0x74, 0xe9, 0x0a]),
    "late-nul.txt": "x\n".repeat(5_000) + "\0\n",
    "no-newline": "no newline",
    "empty": "",
    "staged.txt": null,
    "link": null,
    "untracked/deep/é ü.txt": "changed\n",
    'odd "quoted"\tname\n.txt': "changed\n",
  });
  await git(agent, ["mv", "new name.txt", "moved.txt"]);
  await Deno.chmod(`${agent}/keep.txt`, 0o755);
  await Deno.chmod(`${agent}/tool.sh`, 0o644);
  await Deno.remove(`${agent}/broken-link`);
  await Deno.symlink("keep.txt", `${agent}/broken-link`);
  await Deno.symlink("../keep.txt", `${agent}/untracked/up`);
  const head = await world.push(agent, snapshot.resultBranch);

  const before = await inventory(dir);
  const result = await world.fetch();
  assertEquals(await inventory(dir), before);
  assertEquals(
    [result.status, result.base, result.head, result.commits],
    ["changed", snapshot.commit, head, 1],
  );
  assertEquals(result.count, result.files.length);
  const change = (path: string) =>
    result.changes.find((item: { path: string }) => item.path === path);
  assertEquals(change("edit.txt"), {
    path: "edit.txt",
    status: "modified",
    insertions: 1,
    deletions: 0,
  });
  assertEquals(change("new.bin"), { path: "new.bin", status: "added" });
  assertEquals(change("moved.txt").from, "new name.txt");
  assertStringIncludes(result.raw, "+four\n");

  await apply(dir, result.raw);
  const applied = await files(dir);
  for (const path of ignored) delete applied[path];
  assertEquals(applied, await files(agent));
});

Deno.test("no branch, no changes, and changes are told apart", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await assertRejects(world.fetch.bind(world), ArtifactsError, "No snapshot");

  const snapshot = await world.send(dir);
  const missing = await world.fetch();
  assertEquals([missing.status, missing.head, missing.raw, missing.count], [
    "missing",
    undefined,
    "",
    0,
  ]);

  const agent = await world.clone(snapshot);
  await git(agent, ["push", "-q", "origin", `HEAD:${snapshot.resultBranch}`]);
  const same = await world.fetch();
  assertEquals([same.status, same.head, same.commits], [
    "unchanged",
    snapshot.commit,
    0,
  ]);

  await write(agent, { "a.txt": "b\n" });
  await commitAll(agent);
  await write(agent, { "a.txt": "a\n" });
  await world.push(agent, snapshot.resultBranch);
  const undone = await world.fetch();
  assertEquals([undone.status, undone.commits, undone.raw], [
    "unchanged",
    2,
    "",
  ]);
});

Deno.test("an older result is not taken for the result of a newer snapshot", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const first = await world.send(dir);
  assertEquals((await world.work(first, { "a.txt": "b\n" })).status, "changed");
  const second = await world.send(dir);
  assertNotEquals(second.resultBranch, first.resultBranch);
  assertEquals((await world.fetch()).status, "missing");
  await assertRejects(
    () => world.fetch({ branch: first.resultBranch }),
    ResultError,
    "does not start from the snapshot",
  );
});

Deno.test("only the files leave, not the history or who made it", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "password": "hunter2\n" });
  await write(dir, { "password": null, "a.txt": "a\n" });
  await commitAll(dir);
  await world.send(dir);
  const { dir: remote } = world.cloud.repos.get("app")!;
  const log = await git(remote, ["log", "--all", "--format=%an %ae %P|%B"]);
  assert(/^Swamp swamp@localhost \|/.test(log), log);
  assertEquals(log.match(/@/g)?.length, 1);
  const objects = await git(remote, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objecttype)",
  ]);
  assertEquals(objects.split("\n").toSorted(), ["blob", "commit", "tree"]);
});

Deno.test("files that look like secrets are refused unless allowed", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({
    "a.txt": "a\n",
    "server.key": "k\n",
  });
  await write(dir, { "config/.env": "KEY=1\n", ".env.example": "KEY=\n" });
  const error = await assertRejects(() => world.send(dir), CheckoutError);
  assertStringIncludes(error.message, '"config/.env", "server.key"');
  assertEquals(world.cloud.seen(/git-receive-pack|POST/).length, 0);

  const snapshot = await world.send(dir, {
    exclude: ["./config/"],
    allowSecretFiles: ["server.key"],
  });
  assertEquals(snapshot.files, [".env.example", "a.txt", "server.key"]);
  assertEquals(snapshot.excluded, ["config/.env"]);
  assertEquals(snapshot.allowedSecretFiles, ["server.key"]);
});

Deno.test("excluded files are left out, and the result does not delete them", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n", "big/x": "x\n" });
  const snapshot = await world.send(dir, { exclude: ["big"] });
  assertEquals([snapshot.files, snapshot.excluded], [["a.txt"], ["big/x"]]);
  assertEquals(snapshot.uncommitted, []);
  const result = await world.work(snapshot, { "a.txt": "b\n" });
  await apply(dir, result.raw);
  assertEquals(await Deno.readTextFile(`${dir}/big/x`), "x\n");
});

Deno.test("what Artifacts would refuse is refused before anything is sent", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await Deno.writeFile(`${dir}/big.bin`, new Uint8Array());
  await Deno.truncate(`${dir}/big.bin`, 33_554_433);
  await assertRejects(() => world.send(dir), CheckoutError, '"big.bin"');

  await Deno.remove(`${dir}/big.bin`);
  for (const name of ["1", "2", "3"]) {
    await write(dir, { [name]: bytes(24_000_000) });
  }
  await assertRejects(() => world.send(dir), CheckoutError, "when packed");

  for (const name of ["1", "2", "3"]) await write(dir, { [name]: null });
  const stream = Array.from(
    { length: 50_001 },
    (_, n) => `M 100644 inline many/${n}\ndata ${String(n).length}\n${n}\n`,
  );
  await git(
    dir,
    ["fast-import", "--quiet", "--force"],
    {},
    `commit refs/heads/many\ncommitter T <t@t> 1 +0000\ndata 0\n${
      stream.join("")
    }`,
  );
  // As in a sparse checkout, so that the files need not be on disk.
  await git(dir, ["read-tree", "many"]);
  await git(
    dir,
    ["update-index", "--skip-worktree", "-z", "--stdin"],
    {},
    stream.map((_, n) => `many/${n}\0`).join(""),
  );
  await assertRejects(() => world.send(dir), CheckoutError, "Git objects");
  assertEquals(world.cloud.seen(/git-receive-pack|POST/).length, 0);
});

Deno.test("a repository without commits can be sent, even without files", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout();
  const empty = await world.send(dir);
  assertEquals([empty.files, empty.base], [[], { branch: "main" }]);
  const result = await world.work(empty, { "first.txt": "1\n" });
  await apply(dir, result.raw);

  const snapshot = await world.send(dir);
  assertEquals(snapshot.uncommitted, [{ path: "first.txt", status: "added" }]);
});

Deno.test("an unfinished merge is sent with its conflict markers", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n", "b.txt": "b\n" });
  await git(dir, ["checkout", "-q", "-b", "other"]);
  await write(dir, { "a.txt": "other\n", "b.txt": null });
  await commitAll(dir);
  await git(dir, ["checkout", "-q", "main"]);
  await write(dir, { "a.txt": "main\n", "b.txt": "changed\n" });
  await commitAll(dir);
  await git(dir, ["merge", "-q", "other"]).catch(() => {});

  const snapshot = await world.send(dir);
  assertEquals(snapshot.base.inProgress, "merge");
  assertEquals(snapshot.conflicts, ["a.txt", "b.txt"]);
  const agent = await world.clone(snapshot);
  const text = await Deno.readTextFile(`${agent}/a.txt`);
  assertStringIncludes(text, "<<<<<<< HEAD\nmain\n");
  const result = await world.work(snapshot, { "a.txt": "both\n" });
  await apply(dir, result.raw);
  assertEquals(await Deno.readTextFile(`${dir}/a.txt`), "both\n");
});

Deno.test("shallow clones and linked worktrees can be sent", async () => {
  await using world = await World.open();
  const origin = await world.shop.checkout({ "a.txt": "a\n" }, "origin");
  await write(origin, { "a.txt": "b\n" });
  await commitAll(origin);
  const shallow = `${world.shop.dir}/shallow`;
  await git(world.shop.dir, [
    "clone",
    "-q",
    "--depth=1",
    `file://${origin}`,
    shallow,
  ]);
  await write(shallow, { "b.txt": "b\n" });
  const first = await world.send(shallow);
  assertEquals((await world.work(first, { "a.txt": "c\n" })).count, 1);

  const linked = `${world.shop.dir}/linked`;
  await git(origin, ["worktree", "add", "-q", "-b", "side", linked]);
  await write(linked, { "a.txt": "linked\n" });
  await git(linked, ["add", "a.txt"]);
  await write(linked, { "c.txt": "c\n" });
  const main = await inventory(origin);
  const second = await world.send(linked);
  assertEquals(await inventory(origin), main);
  assertEquals([second.base.branch, second.files], ["side", [
    "a.txt",
    "c.txt",
  ]]);
  const result = await world.work(second, { "a.txt": "agent\n" });
  await apply(linked, result.raw);
  assertEquals(await Deno.readTextFile(`${linked}/a.txt`), "agent\n");
});

Deno.test("a change right after git add, to the same size, is seen", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  // All that tells Git of the change then is the time of the index.
  await git(dir, ["config", "core.checkStat", "minimal"]);
  await git(dir, ["config", "core.trustctime", "false"]);
  for (const split of ["--no-split-index", "--split-index"]) {
    const past = 1_700_000_000;
    await Deno.utime(`${dir}/a.txt`, past, past);
    await git(dir, ["add", "a.txt"]);
    await git(dir, ["update-index", split]);
    await write(dir, { "a.txt": split === "--split-index" ? "B\n" : "A\n" });
    for (const file of ["a.txt", ".git/index"]) {
      await Deno.utime(`${dir}/${file}`, past, past);
    }
    const snapshot = await world.send(dir);
    assertEquals(snapshot.uncommitted, [{ path: "a.txt", status: "modified" }]);
    assertEquals(await files(await world.clone(snapshot)), await files(dir));
  }
});

Deno.test("a split index and an untracked cache are only read", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n", "b.txt": "b\n" });
  await git(dir, ["config", "core.untrackedCache", "true"]);
  await git(dir, ["config", "core.splitIndex", "true"]);
  await git(dir, ["update-index", "--split-index"]);
  await write(dir, { "a.txt": "A\n", "c.txt": "c\n" });
  await git(dir, ["add", "a.txt"]);
  // Git renews the time of a shared index, but only when it is older.
  for await (const { name } of Deno.readDir(`${dir}/.git`)) {
    if (name.startsWith("sharedindex.")) {
      await Deno.utime(`${dir}/.git/${name}`, 1_700_000_000, 1_700_000_000);
    }
  }
  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, ["a.txt", "b.txt", "c.txt"]);
  assertEquals(await files(await world.clone(snapshot)), await files(dir));
});

Deno.test("a partial clone can be sent when it has the files", async () => {
  await using world = await World.open();
  const origin = await world.shop.checkout({ "a.txt": "a\n", "b/c": "c\n" });
  await git(origin, ["config", "uploadpack.allowFilter", "true"]);
  const dir = `${world.shop.dir}/partial`;
  const clone = ["clone", "-q", "--filter=blob:none"];
  await git(world.shop.dir, [...clone, `file://${origin}`, dir]);
  await write(dir, { "a.txt": "A\n" });
  const snapshot = await world.send(dir);
  assertEquals(await files(await world.clone(snapshot)), await files(dir));

  // Git would have to fetch this one, from a server the user did not name.
  const sparse = `${world.shop.dir}/sparse`;
  await git(world.shop.dir, [
    ...clone,
    "--sparse",
    `file://${origin}`,
    sparse,
  ]);
  const error = await assertRejects(() => world.send(sparse), CheckoutError);
  assertStringIncludes(error.message, "partial clone");
});

Deno.test("submodules go as a commit id, nested repositories not at all", async () => {
  await using world = await World.open();
  const library = await world.shop.checkout({ "lib.txt": "x\n" }, "library");
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await git(dir, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "--quiet",
    "add",
    library,
    "lib",
  ]);
  await commitAll(dir);
  await write(dir, { "lib/lib.txt": "changed\n" });
  await git(dir, ["init", "-q", "nested"]);
  await write(dir, { "nested/secret.txt": "x\n" });

  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, [".gitmodules", "a.txt"]);
  assertEquals(snapshot.submodules, [{
    path: "lib",
    commit: await git(library, ["rev-parse", "HEAD"]),
  }]);
  assertEquals(snapshot.nestedRepositories, ["nested"]);
  assertStringIncludes(world.store.logs.join(), "files of submodules");
  const result = await world.work(snapshot, { "a.txt": "b\n" });
  assertEquals(result.files, ["a.txt"]);
  await apply(dir, result.raw);
});

Deno.test("files hidden by a sparse checkout are sent as committed", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "in/a": "a\n", "out/b": "b\n" });
  await git(dir, ["sparse-checkout", "set", "in"]);
  await write(dir, { "in/a": "changed\n" });
  const snapshot = await world.send(dir);
  assertEquals(snapshot.files, ["in/a", "out/b"]);
  assertEquals(snapshot.uncommitted, [{ path: "in/a", status: "modified" }]);
});

Deno.test("Git LFS files go as pointers, without running Git LFS", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const ran = `${world.shop.dir}/filter-ran`;
  await git(dir, ["config", "filter.lfs.clean", `touch ${ran}; cat`]);
  await git(dir, ["config", "filter.lfs.smudge", "cat"]);
  await git(dir, ["config", "filter.lfs.required", "true"]);
  const big = bytes(3_000);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", big));
  const pointer =
    `version https://git-lfs.github.com/spec/v1\noid sha256:${hash.toHex()}\nsize 3000\n`;
  await write(dir, {
    ".gitattributes": "*.psd filter=lfs diff=lfs merge=lfs -text\n",
    "new.psd": big,
    "pointer.psd": pointer,
    "empty.psd": "",
  });
  const snapshot = await world.send(dir);
  assertEquals(snapshot.lfsPointers, ["new.psd", "pointer.psd"]);
  await assertRejects(() => Deno.stat(ran), Deno.errors.NotFound);
  const agent = await world.clone(snapshot);
  assertEquals(await git(agent, ["show", "HEAD:new.psd"]), pointer.trim());
  assertEquals(await git(agent, ["show", "HEAD:empty.psd"]), "");
});

Deno.test("files of another filter are refused, because they may be decrypted", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await git(dir, ["config", "filter.crypt.clean", "tr a-z b-za"]);
  await git(dir, ["config", "filter.crypt.smudge", "tr b-za a-z"]);
  await write(dir, {
    ".gitattributes": "*.sec filter=crypt\n",
    "x.sec": "plain\n",
  });
  await commitAll(dir);
  // Later than the index, Git must trust what it knows about the file.
  await new Promise((done) => setTimeout(done, 1_100));
  await git(dir, ["add", "--renormalize", "."]);
  await git(dir, ["status"]);
  const snapshot = await world.send(dir);
  const agent = await world.clone(snapshot);
  assertEquals(await git(agent, ["show", "HEAD:x.sec"]), "qmbjo");

  await write(dir, { "x.sec": "changed\n" });
  await assertRejects(() => world.send(dir), CheckoutError, '"x.sec"');
  assertEquals((await world.send(dir, { exclude: ["x.sec"] })).count, 2);
});

Deno.test("nothing that the user configured runs or redirects the push", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const marker = `${world.shop.dir}/ran`;
  const script = `${world.shop.dir}/script`;
  await Deno.writeTextFile(script, `#!/bin/sh\necho "$0 $*" >> ${marker}\n`);
  await Deno.chmod(script, 0o755);
  for (
    const hook of [
      "pre-push",
      "reference-transaction",
      "post-index-change",
      "pre-commit",
      "commit-msg",
    ]
  ) await Deno.symlink(script, `${dir}/.git/hooks/${hook}`);
  await write(dir, { "b.txt": "b\n" });
  await Deno.remove(marker).catch(() => {});
  await Deno.writeTextFile(
    `${world.shop.dir}/.gitconfig`,
    `[core]
  fsmonitor = ${script}
  askPass = ${script}
  sshCommand = ${script}
[credential]
  helper = ${script}
[gpg]
  program = ${script}
[commit]
  gpgSign = true
[push]
  gpgSign = if-asked
[http]
  extraHeader = X-User-Header: yes
[url "http://127.0.0.1:1/"]
  insteadOf = ${world.cloud.url}/
[diff]
  external = ${script}
  noprefix = true
`,
  );
  const snapshot = await world.send(dir);
  await Deno.remove(`${world.shop.dir}/.gitconfig`);
  const agent = await world.clone(snapshot);
  await write(agent, { "a.txt": "b\n" });
  await world.push(agent, snapshot.resultBranch);
  const result = await world.fetch();
  assertStringIncludes(result.raw, "diff --git a/a.txt b/a.txt\n");
  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
});

Deno.test("files that the user ignores everywhere stay here", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  await write(world.shop.dir, {
    ".config/git/ignore": "*.private\n",
    "checkout/.git/info/exclude": "mine/\n",
    "checkout/x.private": "x\n",
    "checkout/mine/y": "y\n",
  });
  assertEquals((await world.send(dir)).files, ["a.txt"]);
});

Deno.test("line endings survive the round trip", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({
    ".gitattributes": "*.txt text eol=crlf\n",
    "a.txt": "1\r\n2\r\n3\r\n",
    "raw.dat": "1\r\n2\r\n",
  });
  await write(dir, { "a.txt": "1\r\n2\r\n3\r\n4\r\n" });
  const snapshot = await world.send(dir);
  const agent = await world.clone(snapshot);
  await write(agent, { "a.txt": "1\r\n2\r\n4\r\n", "raw.dat": "1\r\n3\r\n" });
  await world.push(agent, snapshot.resultBranch);
  await apply(dir, (await world.fetch()).raw);
  assertEquals(await files(dir), await files(agent));
});

Deno.test("files stored with CRLF keep it under text=auto", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "1\r\n2\r\n" });
  await write(dir, { ".gitattributes": "* text=auto\n" });
  await git(dir, ["add", ".gitattributes"]);
  await git(dir, ["commit", "-q", "-m", "attributes"]);
  await write(dir, { "a.txt": "1\r\n2\r\n3\r\n" });
  const snapshot = await world.send(dir);
  const agent = await world.clone(snapshot);
  assertEquals(await files(agent), await files(dir));
  const result = await world.work(snapshot, { "a.txt": "1\r\n3\r\n" });
  await apply(dir, result.raw);
  assertEquals(await Deno.readTextFile(`${dir}/a.txt`), "1\r\n3\r\n");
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
  await refuse(bare, "must be run in a work tree");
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
  await world.cloud.addRepo("app");
  await assertRejects(() => world.fetch(), MismatchError, "not the one");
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
    await world.work(await world.send(dir), { "a.txt": "b\n" });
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
    assertStringIncludes(seen, "fetch --quiet");
    assert(world.cloud.secrets.length >= 3);
    assert(!/art_v2|cf-api-token/.test(seen), seen);
  } finally {
    Deno.env.set("PATH", path);
  }
});

Deno.test("a push is tried again when the server is busy", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  world.cloud.fail(/info\/refs/, () => new Response("busy", { status: 503 }));
  await world.send(dir);
  world.cloud.fail(/info\/refs/, () => new Response("busy", { status: 503 }));
  assertEquals((await world.fetch()).status, "missing");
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

Deno.test("a branch with dangerous contents is refused", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const snapshot = await world.send(dir);
  const agent = await world.clone(snapshot);
  const blob = await git(agent, ["hash-object", "-w", "--stdin"], {}, "x");
  const config = await git(
    agent,
    ["mktree"],
    {},
    `100644 blob ${blob}\tconfig`,
  );
  // Git refuses to write this tree itself.
  const entry = `printf '40000 .git\\0'; printf %s ${config} | xxd -r -p`;
  const tree = new TextDecoder().decode(
    (await new Deno.Command("sh", {
      cwd: agent,
      args: [
        "-c",
        `{ ${entry}; } | git hash-object -t tree -w --stdin --literally`,
      ],
    }).output()).stdout,
  ).trim();
  const commit = await git(
    agent,
    ["commit-tree", tree, "-p", snapshot.commit, "-m", "x"],
  );
  await git(agent, [
    "push",
    "-q",
    "origin",
    `${commit}:refs/heads/${snapshot.resultBranch}`,
  ]);
  await assertRejects(() => world.fetch(), ResultError, "dangerous contents");
});

Deno.test("a patch can be too large, and the branch can have another name", async () => {
  await using world = await World.open();
  const dir = await world.shop.checkout({ "a.txt": "a\n" });
  const snapshot = await world.send(dir);
  const agent = await world.clone(snapshot);
  await write(agent, { "b.txt": "line\n".repeat(1_000) });
  await world.push(agent, "agents/pi-1");
  assertEquals((await world.fetch()).status, "missing");
  const result = await world.fetch({ branch: "agents/pi-1" });
  assertEquals([result.branch, result.count], ["agents/pi-1", 1]);
  await assertRejects(
    () => world.fetch({ branch: "agents/pi-1", maxPatchBytes: 1_000 }),
    ResultError,
    "larger than 1000 bytes",
  );
  for (const branch of ["-x", "a..b", "a/", "a.lock", "a//b", "a b"]) {
    await assertRejects(() => world.fetch({ branch }));
  }
});
