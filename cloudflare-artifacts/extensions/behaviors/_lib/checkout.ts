// SPDX-License-Identifier: MIT
/** Copies a local checkout's files into one commit and pushes it. @module */
import { isAbsolute } from "node:path";
import { CheckoutError, GitError } from "./errors.ts";
import { looksSecret } from "./secrets.ts";
import { clean, some } from "./text.ts";

// Cloudflare's limits: https://developers.cloudflare.com/artifacts/platform/limits/
export const MAX_FILE_BYTES = 33_554_432;
export const MAX_OBJECTS = 50_000;
type Setting = readonly [key: string, value: string];
// `ls-files` and `update-index` invoke a configured fsmonitor hook.
const NO_FSMONITOR: Setting = ["core.fsmonitor", "false"];
// `update-index` runs the post-index-change hook from hooksPath, and push
// would run a pre-push hook from it.
const NO_HOOKS: Setting = ["core.hooksPath", "/dev/null"];
function fail(message: string): never {
  throw new CheckoutError(message);
}
function environment(config: readonly Setting[], env: Record<string, string>) {
  const result: Record<string, string> = {};
  Object.assign(result, Deno.env.toObject(), {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
  });
  for (const [index, [key, value]] of config.entries()) {
    result[`GIT_CONFIG_KEY_${index}`] = key;
    result[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return Object.assign(result, env);
}

function git(
  cwd: string,
  signal: AbortSignal,
  settings: readonly Setting[] = [],
  env: Record<string, string> = {},
  secrets?: readonly string[],
) {
  return async (args: readonly string[], stdin?: string) => {
    signal.throwIfAborted();
    const command = new Deno.Command("git", {
      args: [...args],
      cwd,
      env: environment(settings, env),
      clearEnv: true,
      stdin: stdin === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
      signal,
    });
    let output: Deno.CommandOutput;
    if (stdin === undefined) {
      output = await command.output();
    } else {
      const child = command.spawn();
      const written = new Blob([stdin]).stream().pipeTo(child.stdin)
        .catch(() => {});
      [output] = await Promise.all([child.output(), written]);
    }
    signal.throwIfAborted();
    if (output.code === 0) return output;
    const stderr = clean(decode(output.stderr), secrets);
    throw new GitError(
      output.code,
      stderr,
      `git ${args[0]} failed (exit ${output.code}): ${stderr || "no message"}`,
    );
  };
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
export async function pushCommit(
  repoDir: string,
  remote: { url: string; token: string },
  commit: string,
  branch: string,
  signal: AbortSignal,
): Promise<void> {
  // An empty helper resets the user's configured credential helpers.
  const settings: Setting[] = [
    ["credential.helper", ""],
    ["http.extraHeader", `Authorization: Bearer ${remote.token}`],
    NO_HOOKS,
  ];
  const run = git(repoDir, signal, settings, {}, [remote.token]);
  await run(["push", remote.url, `${commit}:refs/heads/${branch}`]);
}

export async function createCommit(
  path: string,
  exclude: readonly string[],
  allowSecretFiles: readonly string[],
  workDir: string,
  signal: AbortSignal,
) {
  const top = await findTop(path, signal);
  const settings = [NO_FSMONITOR, NO_HOOKS];
  const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const list = await git(top, signal, settings)(args);
  let listed: string[] = [];
  try {
    listed = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(list.stdout).split("\0").slice(0, -1);
  } catch {
    fail("A file name is not valid UTF-8. Rename the file first.");
  }
  const isLeftOut = matcher(exclude);
  const files: string[] = [];
  const excluded: string[] = [];
  let bytes = 0;
  for (const file of new Set(listed)) {
    if (file.endsWith("/")) continue;
    const info = await Deno.lstat(`${top}/${file}`).catch((error) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      if (error instanceof Deno.errors.NotADirectory) return undefined;
      throw error;
    });
    // A tracked file that is no longer on disk is left out.
    if (!info?.isFile && !info?.isSymlink) continue;
    if (isLeftOut(file)) excluded.push(file);
    else {
      if (info.size > MAX_FILE_BYTES) fail(`Too big: ${some([file])}`);
      files.push(file);
      bytes += info.size;
    }
  }
  const secret = files.filter(looksSecret);
  const allowed = matcher(allowSecretFiles);
  const refused = secret.filter((file) => !allowed(file));
  if (refused.length) fail(`Secret-like names: ${some(refused)}.`);
  const dirs = new Set([""]);
  for (const file of files) {
    for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) {
      dirs.add(file.slice(0, at));
    }
  }
  const objects = files.length + dirs.size + 1;
  if (objects > MAX_OBJECTS) fail(`Too many Git objects: ${MAX_OBJECTS}.`);
  const repoDir = `${workDir}/snapshot.git`;
  await git(workDir, signal)(
    ["init", "-q", "--bare", "--template=", "--object-format=sha1", repoDir],
  );
  const env = {
    GIT_DIR: repoDir,
    GIT_WORK_TREE: top,
    GIT_INDEX_FILE: `${workDir}/index`,
  };
  const config: Setting[] = [
    ["user.name", "Swamp"],
    ["user.email", "swamp@localhost"],
    ["core.safecrlf", "false"],
    ...settings,
  ];
  const repo = git(workDir, signal, config, env);
  await repo(["read-tree", "--empty"]);
  if (files.length) {
    await repo(
      ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
      files.map((file) => `${file}\0`).join(""),
    );
  }
  const tree = decode((await repo(["write-tree"])).stdout).trim();
  const msg = `Snapshot of a checkout\n\nSnapshot-Id: ${crypto.randomUUID()}\n`;
  const commit = decode(
    (await repo(["commit-tree", tree, "-F", "-"], msg)).stdout,
  ).trim();
  return [repoDir, commit, top, files, bytes, excluded, secret] as const;
}
async function findTop(path: string, signal: AbortSignal): Promise<string> {
  if (!isAbsolute(path)) fail(`path must be absolute, not "${path}".`);
  const real = await Deno.realPath(path).catch(() => undefined);
  const info = real ? await Deno.stat(real).catch(() => undefined) : undefined;
  if (!real || !info?.isDirectory) fail(`There is no directory "${path}".`);
  const args = [
    "rev-parse",
    "--path-format=absolute",
    "--show-object-format",
    "--show-toplevel",
  ];
  const output = await git(real, signal, [NO_FSMONITOR, NO_HOOKS])(args);
  const lines = decode(output.stdout).trimEnd().split("\n");
  if (lines.length !== 2) fail("The path of the directory has a line break.");
  const [format, top] = lines;
  if (format !== "sha1") fail(`Artifacts supports only sha1, not ${format}.`);
  const here = await Deno.realPath(top);
  if (here !== real) fail("Give the checkout's top folder");
  return top;
}

function matcher(items: readonly string[]): (path: string) => boolean {
  const wanted = new Set(
    items.map((item) => item.replace(/^\.\//, "").replace(/\/+$/, "")),
  );
  return (path) => {
    const parts = path.split("/");
    return parts.some((_, at) => wanted.has(parts.slice(0, at + 1).join("/")));
  };
}
