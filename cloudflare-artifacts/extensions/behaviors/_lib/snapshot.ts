// SPDX-License-Identifier: MIT
/**
 * Turns a checkout, as it is on disk, into one commit in a repository of our
 * own.
 *
 * Nothing is written to the checkout or its `.git`. Git gets a copy of the
 * index and an object directory in a temporary folder; the user's objects are
 * only read. Git still does the work with the user's configuration, so the
 * files are stored as `git add` would store them, and `git apply` can later
 * match a patch with the checkout.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { CheckoutError, GitError } from "./errors.ts";
import { Git, initRepository, type Setting } from "./git.ts";
import { changesOf } from "./diff.ts";
import type { Change, SnapshotRecord } from "./schemas.ts";
import { looksSecret } from "./secrets.ts";
import { some } from "./text.ts";

// Cloudflare's limits: https://developers.cloudflare.com/artifacts/platform/limits/
/** Largest file that Artifacts takes. */
export const MAX_FILE_BYTES = 33_554_432;
/** Largest push that Artifacts takes. */
export const MAX_PACK_BYTES = 67_108_864;
/** Most files, folders, and commits in one push. */
export const MAX_OBJECTS = 50_000;

/** The tree without any files, which Git always knows. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Mode of a submodule. */
const GITLINK = "160000";
const LFS_HEADER = "version https://git-lfs.github.com/spec/v1\n";
/** Who made the commit. The user's name and address stay here. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Swamp",
  GIT_AUTHOR_EMAIL: "swamp@localhost",
  GIT_COMMITTER_NAME: "Swamp",
  GIT_COMMITTER_EMAIL: "swamp@localhost",
};
const IN_PROGRESS = [
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
] as const;

/** What to take. */
export interface SnapshotOptions {
  path: string;
  /** Files and folders to leave out, relative to `path`. */
  exclude: readonly string[];
  /** Files that may be sent although their names look like secrets. */
  allowSecretFiles: readonly string[];
  /** An empty folder that the caller deletes. */
  workDir: string;
  signal: AbortSignal;
}

/** A commit that is ready to be pushed, and what is in it. */
export interface Snapshot extends
  Pick<
    SnapshotRecord,
    | "allowedSecretFiles"
    | "base"
    | "bytes"
    | "commit"
    | "conflicts"
    | "excluded"
    | "files"
    | "lfsPointers"
    | "nestedRepositories"
    | "packBytes"
    | "path"
    | "submodules"
  > {
  uncommitted: Change[];
  /** Our repository, which holds the commit and nothing else. */
  gitDir: string;
}

/** The user's checkout. */
interface Checkout {
  top: string;
  gitDir: string;
  index: string;
  objects: string;
}

/** A path in the index. */
interface Entry {
  path: string;
  mode: string;
  /** The stored versions: one, or up to three in an unfinished merge. */
  ids: string[];
  unmerged: boolean;
  /** The user told Git not to look at the file on disk. */
  fromIndex: boolean;
}

/** Take a snapshot of a checkout. */
export async function takeSnapshot(
  options: SnapshotOptions,
): Promise<Snapshot> {
  const { workDir, signal } = options;
  const checkout = await findCheckout(options.path, signal);
  const gitDir = await initRepository(workDir, signal);
  const env = {
    GIT_DIR: checkout.gitDir,
    GIT_WORK_TREE: checkout.top,
    GIT_INDEX_FILE: `${workDir}/index`,
    GIT_OBJECT_DIRECTORY: `${workDir}/objects`,
  };
  const seeing = {
    ...env,
    ...IDENTITY,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: quote(checkout.objects),
  };
  await Deno.mkdir(`${env.GIT_OBJECT_DIRECTORY}/pack`, { recursive: true });
  await copyIndex(checkout, gitDir, env.GIT_INDEX_FILE, signal);

  const drivers = await filterDrivers(
    Git.forCheckout(checkout.top, signal, env),
  );
  const settings: Setting[] = [
    ["core.safecrlf", "false"],
    ["core.splitIndex", "false"],
    ["index.sparse", "false"],
    ["i18n.commitEncoding", "UTF-8"],
    ["pack.packSizeLimit", "0"],
    ...drivers.flatMap((name): Setting[] => [
      [`filter.${name}.clean`, ""],
      [`filter.${name}.process`, ""],
      [`filter.${name}.required`, "false"],
    ]),
  ];
  const git = Git.forCheckout(checkout.top, signal, seeing, settings);
  // When Git is about to write an object that it can already see, it updates
  // the time of that file instead. So what writes must not see the user's.
  const writer = Git.forCheckout(
    checkout.top,
    signal,
    env,
    settings,
  );

  const base = await readBase(git, checkout.gitDir);
  const tracked = await trackedEntries(git);
  const others = await git.list(
    ["ls-files", "-z", "--others", "--exclude-standard"],
  );
  // Git names a repository inside the checkout with a slash at the end.
  const nested = others.filter((path) => path.endsWith("/"));
  const untracked = others.filter((path) => !path.endsWith("/"));

  const isLeftOut = matcher(options.exclude);
  const kept = tracked.filter(({ path }) => !isLeftOut(path));
  const onDisk = [
    ...kept.filter(({ fromIndex }) => !fromIndex).map(({ path }) => path),
    ...untracked.filter((path) => !isLeftOut(path)),
  ];
  const removed = tracked.filter(({ path }) => isLeftOut(path))
    .map(({ path }) => path);

  const filtered = await splitFiltered(git, onDisk, drivers);
  const sizes = await fileSizes(
    checkout.top,
    onDisk.filter((path) => !filtered.has(path)),
  );
  refuseLarge(sizes);

  // Writing the index also expands the folders of a sparse one.
  await git.run(
    ["update-index", "--force-write-index", "--force-remove", "-z", "--stdin"],
    { stdin: joined(removed) },
  );
  const changed = new Set(
    await git.list(
      ["diff-files", "-z", "--name-only", "--ignore-submodules=all"],
    ),
  );
  await copyForConversion(git, kept, changed, env.GIT_OBJECT_DIRECTORY);
  await writer.run(
    ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
    { stdin: joined(onDisk.filter((path) => !filtered.has(path))) },
  );
  await addFiltered(writer, {
    top: checkout.top,
    workDir,
    filtered,
    changed,
    modes: new Map(kept.map(({ path, mode }) => [path, mode])),
  });

  const tree = (await writer.text(["write-tree", "--missing-ok"])).trim();
  // Only writes the commit, which is new, and has to see folders that Git had
  // already stored.
  const commit = (await git.text(["commit-tree", tree, "-F", "-"], {
    // The id keeps two snapshots of the same files apart.
    stdin: `Snapshot of a checkout\n\nSnapshot-Id: ${crypto.randomUUID()}\n`,
  })).trim();
  const packBytes = await pack(git, gitDir, commit).catch(async (error) => {
    const missing = error instanceof GitError && await explainMissing(git);
    throw missing || error;
  });

  const contents = await readTree(gitDir, commit, signal);
  refuseLarge(contents.files);
  const files = [...contents.files.keys()];
  const allowed = matcher(options.allowSecretFiles);
  const secret = files.filter(looksSecret);
  const refused = secret.filter((path) => !allowed(path));
  if (refused.length) {
    throw new CheckoutError(
      `The names of these files look like secrets: ${
        some(refused)
      }. Nothing was sent. Leave them out with exclude, or send them with allowSecretFiles.`,
    );
  }
  const present = new Set(files);
  const uncommitted = await changesOf(
    git,
    base.commit ? `${base.commit}^{tree}` : EMPTY_TREE,
    commit,
  );
  return {
    gitDir,
    commit,
    packBytes,
    base,
    files,
    path: checkout.top,
    bytes: [...contents.files.values()].reduce((sum, size) => sum + size, 0),
    uncommitted: uncommitted.filter(({ path }) => !isLeftOut(path)),
    conflicts: kept.filter(({ path, unmerged }) =>
      unmerged && present.has(path)
    ).map(({ path }) => path),
    lfsPointers: await lfsPointers(git, contents.files, filtered),
    submodules: contents.submodules,
    nestedRepositories: nested.map((path) => path.slice(0, -1)),
    excluded: [
      ...removed,
      ...untracked.filter(isLeftOut),
    ],
    allowedSecretFiles: secret,
  };
}

/** Find the checkout whose top folder is `path`. */
async function findCheckout(
  path: string,
  signal: AbortSignal,
): Promise<Checkout> {
  if (!isAbsolute(path)) {
    throw new CheckoutError(`path must be absolute, not "${path}".`);
  }
  let real: string;
  try {
    real = await Deno.realPath(path);
    if (!(await Deno.stat(real)).isDirectory) throw new Error();
  } catch {
    throw new CheckoutError(`There is no directory "${path}".`);
  }
  const lines = (await Git.forCheckout(real, signal).text([
    "rev-parse",
    "--path-format=absolute",
    "--show-object-format",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-path",
    "index",
    "--git-path",
    "objects",
  ])).split("\n");
  if (lines.length !== 6) {
    throw new CheckoutError("The path of the directory has a line break.");
  }
  const [format, top, gitDir, index, objects] = lines;
  if (await Deno.realPath(top) !== real) {
    throw new CheckoutError(
      `"${path}" is a folder inside the Git checkout "${top}". Give the checkout's top folder.`,
    );
  }
  if (format !== "sha1") {
    throw new CheckoutError(
      `The repository uses ${format} object ids. Artifacts supports only sha1.`,
    );
  }
  return { top, gitDir, index, objects };
}

/**
 * Copy the index. One that is split has most of its content in a shared file
 * next to it, and Git updates the time of that file whenever it reads it. So
 * our own repository joins the two, from copies.
 */
async function copyIndex(
  { gitDir: from, index }: Checkout,
  gitDir: string,
  to: string,
  signal: AbortSignal,
): Promise<void> {
  const info = await lstat(index);
  if (!info) return;
  await Deno.copyFile(index, to);
  // Git looks again at files that changed in the second of the index's time. A
  // copy with a newer time would hide such a change.
  const seconds = Math.floor((info.mtime?.getTime() ?? 0) / 1_000);
  const keepTime = () => Deno.utime(to, seconds, seconds);
  await keepTime();
  const shared: string[] = [];
  for await (const { name } of Deno.readDir(from)) {
    if (!/^sharedindex\.[0-9a-f]+$/.test(name)) continue;
    await Deno.copyFile(`${from}/${name}`, `${gitDir}/${name}`);
    shared.push(`${gitDir}/${name}`);
  }
  if (!shared.length) return;
  await Git.isolated(gitDir, signal, {
    settings: [["core.bare", "false"], ["core.splitIndex", "false"]],
    env: { GIT_DIR: gitDir, GIT_WORK_TREE: gitDir, GIT_INDEX_FILE: to },
  })
    .run(["update-index", "--force-write-index"]);
  await keepTime();
  for (const file of shared) await Deno.remove(file);
}

async function readBase(
  git: Git,
  gitDir: string,
): Promise<SnapshotRecord["base"]> {
  const read = async (args: string[]) =>
    (await git.text(args, { allow: [1] })).trim() || undefined;
  let inProgress: SnapshotRecord["base"]["inProgress"];
  for (const [file, name] of IN_PROGRESS) {
    if (await exists(`${gitDir}/${file}`)) {
      inProgress = name;
      break;
    }
  }
  return {
    commit: await read(["rev-parse", "--verify", "-q", "HEAD^{commit}"]),
    branch: await read(["symbolic-ref", "-q", "--short", "HEAD"]),
    inProgress,
  };
}

/** Every path in the index, once. */
async function trackedEntries(git: Git): Promise<Entry[]> {
  const entries = new Map<string, Entry>();
  for (const line of await git.list(["ls-files", "-z", "-v", "--stage"])) {
    const tab = line.indexOf("\t");
    const [tag, mode, id, stage] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    entries.set(path, {
      path,
      mode,
      ids: [...entries.get(path)?.ids ?? [], id],
      unmerged: stage !== "0",
      // S: skip-worktree, as in a sparse checkout. Lower case: assume-unchanged.
      fromIndex: tag === "S" || tag !== tag.toUpperCase(),
    });
  }
  return [...entries.values()];
}

/** Names of the configured filters, such as `lfs`. */
async function filterDrivers(git: Git): Promise<string[]> {
  const keys = await git.list(
    ["config", "-z", "--name-only", "--get-regexp", "^filter\\."],
    { allow: [1] },
  );
  const names = keys.flatMap((key) =>
    key.match(/^filter\.(.+)\.(?:clean|process)$/)?.[1] ?? []
  );
  return [...new Set(names)];
}

/**
 * Files that Git would pass through a configured filter, with its name.
 *
 * Their content on disk is not what Git stores: for Git LFS it is the large
 * file instead of a pointer, for git-crypt it is the decrypted secret. The
 * filter cannot run either, because it may write to `.git`.
 */
async function splitFiltered(
  git: Git,
  paths: readonly string[],
  drivers: readonly string[],
): Promise<Map<string, string>> {
  const filtered = new Map<string, string>();
  if (!drivers.length) return filtered;
  const fields = await git.list(["check-attr", "-z", "--stdin", "filter"], {
    stdin: joined(paths),
  });
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const driver = fields[index + 2];
    if (drivers.includes(driver)) filtered.set(fields[index], driver);
  }
  return filtered;
}

/**
 * Copy what Git reads while it converts line endings: the stored version of
 * every changed file, and all attributes.
 */
async function copyForConversion(
  git: Git,
  entries: readonly Entry[],
  changed: ReadonlySet<string>,
  objects: string,
): Promise<void> {
  const ids = entries.filter(({ path, mode }) =>
    mode !== GITLINK &&
    (changed.has(path) || /(^|\/)\.gitattributes$/.test(path))
  ).flatMap(({ ids }) => ids);
  if (!ids.length) return;
  await git.run(["pack-objects", "--quiet", `${objects}/pack/pack`], {
    stdin: ids.map((id) => `${id}\n`).join(""),
  });
}

/** What is needed to store filtered files. */
interface FilteredFiles {
  top: string;
  workDir: string;
  /** Names of the filters by path. */
  filtered: ReadonlyMap<string, string>;
  changed: ReadonlySet<string>;
  /** Modes of the tracked files. */
  modes: ReadonlyMap<string, string>;
}

/** Put filtered files in the index as their filter would have stored them. */
async function addFiltered(
  git: Git,
  { top, workDir, filtered, changed, modes }: FilteredFiles,
): Promise<void> {
  if (!filtered.size) return;
  const pending = [...filtered].filter(([path]) =>
    changed.has(path) || !modes.has(path)
  );
  const plain: string[] = [];
  const pointers: { path: string; mode: string; file: string }[] = [];
  const refused: string[] = [];
  const useMode = (await git.text(
    ["config", "--type=bool", "--default=true", "core.fileMode"],
  )).trim() === "true";
  await Deno.mkdir(`${workDir}/pointers`);
  for (const [path, driver] of pending) {
    const info = await lstat(`${top}/${path}`);
    // Filters see only regular files.
    if (!info?.isFile) plain.push(path);
    else if (driver !== "lfs") refused.push(path);
    else {
      const file = `${workDir}/pointers/${pointers.length}`;
      await Deno.writeTextFile(file, await lfsPointer(`${top}/${path}`, info));
      const known = modes.get(path);
      const mode = known?.startsWith("100") && !useMode
        ? known
        : (info.mode ?? 0) & 0o100
        ? "100755"
        : "100644";
      pointers.push({ path, mode, file });
    }
  }
  if (refused.length) {
    throw new CheckoutError(
      `These files are new or changed, and their .gitattributes filter is not Git LFS: ${
        some(refused)
      }. Nothing was sent, because the filter may be what encrypts them. Commit them, or leave them out with exclude. If they did not change, run git status once and try again.`,
    );
  }
  await git.run(
    ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"],
    { stdin: joined(plain) },
  );
  if (!pointers.length) return;
  const ids = (await git.text([
    "hash-object",
    "-w",
    "--no-filters",
    "--stdin-paths",
  ], { stdin: pointers.map(({ file }) => `${file}\n`).join("") })).split("\n");
  await git.run(["update-index", "-z", "--index-info"], {
    // Mode 0 first: it clears the sides of an unfinished merge.
    stdin: pointers.map(({ path, mode }, index) =>
      `0 ${"0".repeat(40)}\t${path}\0${mode} ${ids[index]} 0\t${path}\0`
    ).join(""),
  });
}

/** What `git lfs clean` would write for a file. */
async function lfsPointer(file: string, info: Deno.FileInfo): Promise<string> {
  if (info.size === 0) return "";
  if (info.size < 1_024) {
    const text = await Deno.readTextFile(file);
    if (text.startsWith(LFS_HEADER)) return text;
  }
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of (await Deno.open(file)).readable) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return `${LFS_HEADER}oid sha256:${hash.digest("hex")}\nsize ${size}\n`;
}

/** The LFS files that really are pointers in the snapshot. */
async function lfsPointers(
  git: Git,
  files: ReadonlyMap<string, number>,
  filtered: ReadonlyMap<string, string>,
): Promise<string[]> {
  const small = [...files].filter(([, size]) => size > 0 && size < 1_024)
    .map(([path]) => path);
  if (!small.length) return [];
  // Also without an installed LFS filter, when the checkout has the pointers.
  const fields = await git.list(["check-attr", "-z", "--stdin", "filter"], {
    stdin: joined(small),
  });
  const marked = new Set(
    [...filtered].filter(([, driver]) => driver === "lfs").map(([path]) =>
      path
    ),
  );
  return small.filter((path, index) =>
    marked.has(path) || fields[index * 3 + 2] === "lfs"
  );
}

/** Say so when a file can be missing because the user never downloaded it. */
async function explainMissing(git: Git): Promise<CheckoutError | undefined> {
  const partial = await git.text(
    ["config", "--get-regexp", "^remote\\..*\\.promisor$"],
    { allow: [1] },
  );
  return partial
    ? new CheckoutError(
      "This is a partial clone, and some committed files that the snapshot needs were never downloaded. Nothing was sent. Run git backfill, or check the files out, and try again.",
    )
    : undefined;
}

/** Pack the commit into our repository and check it against the limits. */
async function pack(
  git: Git,
  gitDir: string,
  commit: string,
): Promise<number> {
  const id = (await git.text(
    ["pack-objects", "--revs", "--quiet", `${gitDir}/objects/pack/pack`],
    { stdin: `${commit}\n` },
  )).trim();
  const file = `${gitDir}/objects/pack/pack-${id}.pack`;
  const { size } = await Deno.stat(file);
  if (size > MAX_PACK_BYTES) {
    throw new CheckoutError(
      `The files are ${size} bytes when packed, and Artifacts takes ${MAX_PACK_BYTES} in one push. Leave some out with exclude.`,
    );
  }
  using handle = await Deno.open(file);
  const header = new Uint8Array(12);
  await handle.read(header);
  const objects = new DataView(header.buffer).getUint32(8);
  if (objects > MAX_OBJECTS) {
    throw new CheckoutError(
      `The files and folders are ${objects} Git objects, and Artifacts takes ${MAX_OBJECTS} in one push. Leave some out with exclude.`,
    );
  }
  return size;
}

/** List the snapshot from our repository, so from what will be sent. */
async function readTree(
  gitDir: string,
  commit: string,
  signal: AbortSignal,
): Promise<
  { files: Map<string, number>; submodules: SnapshotRecord["submodules"] }
> {
  const files = new Map<string, number>();
  const submodules: SnapshotRecord["submodules"] = [];
  const lines = await Git.isolated(gitDir, signal)
    .list(["ls-tree", "-r", "-l", "-z", commit]);
  for (const line of lines) {
    const tab = line.indexOf("\t");
    const [, type, id, size] = line.slice(0, tab).split(/ +/);
    const path = line.slice(tab + 1);
    if (type === "commit") submodules.push({ path, commit: id });
    else files.set(path, Number(size));
  }
  return { files, submodules };
}

async function fileSizes(
  top: string,
  paths: readonly string[],
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (let start = 0; start < paths.length; start += 256) {
    await Promise.all(
      paths.slice(start, start + 256).map(async (path) => {
        const info = await lstat(`${top}/${path}`);
        if (info?.isFile) sizes.set(path, info.size);
      }),
    );
  }
  return sizes;
}

function refuseLarge(sizes: ReadonlyMap<string, number>): void {
  const large = [...sizes].filter(([, size]) => size > MAX_FILE_BYTES)
    .map(([path]) => path);
  if (large.length) {
    throw new CheckoutError(
      `These files are larger than the ${MAX_FILE_BYTES} bytes that Artifacts takes: ${
        some(large)
      }. Nothing was sent. Leave them out with exclude.`,
    );
  }
}

/** Test whether a path is, or is inside, one of the given files or folders. */
function matcher(items: readonly string[]): (path: string) => boolean {
  const wanted = new Set(
    items.map((item) => item.replace(/^\.\//, "").replace(/\/+$/, "")),
  );
  return (path) => {
    let part = path;
    while (part) {
      if (wanted.has(part)) return true;
      part = part.slice(0, Math.max(0, part.lastIndexOf("/")));
    }
    return false;
  };
}

const joined = (paths: readonly string[]) =>
  paths.map((path) => `${path}\0`).join("");

/** Quote a path for a list that Git splits at colons. */
const quote = (path: string) =>
  `"${path.replace(/["\\]/g, (character) => `\\${character}`)}"`;

async function lstat(path: string): Promise<Deno.FileInfo | undefined> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.NotADirectory
    ) return undefined;
    throw error;
  }
}

const exists = async (path: string) => await lstat(path) !== undefined;
