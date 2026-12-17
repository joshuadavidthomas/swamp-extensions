// SPDX-License-Identifier: MIT
/** Moves commits between our temporary repository and a remote. @module */
import { countedChanges, patchOf } from "./diff.ts";
import { GitError, ResultError } from "./errors.ts";
import { Git, gitForRemote, initRepository } from "./git.ts";
import { pause } from "./pause.ts";
import type { ResultRecord } from "./schemas.ts";
import { clean } from "./text.ts";

const ATTEMPTS = 3;
/** Most that a fetch may put on this machine's disk. */
const MAX_FETCH_BYTES = 536_870_912;
/** Failures that can pass: the network, and a busy or limited server. */
const TEMPORARY =
  /error: (429|5\d\d)\b|HTTP (429|5\d\d)\b|could not resolve|couldn't connect|failed to connect|connection (was )?(reset|refused|timed out)|timed out|hung up|early EOF|RPC failed/i;

/** A remote and the token for it. */
export interface Remote {
  url: string;
  token: string;
}

/** Run a Git command again when it failed for a passing reason. */
async function retry<T>(
  signal: AbortSignal,
  command: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1;; attempt++) {
    try {
      return await command();
    } catch (error) {
      const passing = error instanceof GitError && TEMPORARY.test(error.stderr);
      if (!passing || attempt === ATTEMPTS) throw error;
      await pause(1_000 * attempt, signal);
    }
  }
}

/** Push one commit to a new branch. */
export async function pushCommit(
  gitDir: string,
  { url, token }: Remote,
  commit: string,
  branch: string,
  signal: AbortSignal,
): Promise<void> {
  const git = await gitForRemote(gitDir, url, token, signal);
  await retry(signal, () =>
    git.run([
      "push",
      "--quiet",
      "--no-verify",
      "--no-signed",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      url,
      `${commit}:refs/heads/${branch}`,
    ]));
}

/** What to compare. */
export interface FetchOptions {
  remote: Remote;
  /** The snapshot commit. */
  base: string;
  branch: string;
  maxPatchBytes: number;
  /** An empty folder that the caller deletes. */
  workDir: string;
  signal: AbortSignal;
}

/** The part of the stored result that Git knows. */
export type Comparison = Omit<ResultRecord, "repo" | "branch" | "fetchedAt">;

/** Fetch a branch into our own repository and compare it with the snapshot. */
export async function fetchComparison(
  { remote, base, branch, maxPatchBytes, workDir, signal }: FetchOptions,
): Promise<Comparison> {
  const nothing = {
    base,
    commits: 0,
    files: [],
    count: 0,
    changes: [],
    raw: "",
  };
  const gitDir = await initRepository(workDir, signal);
  const ref = `refs/heads/${branch}`;
  const refs = await retry(signal, async () => {
    const git = await gitForRemote(gitDir, remote.url, remote.token, signal);
    return await git.text(["ls-remote", "--quiet", "--", remote.url, ref]);
  });
  // The server chooses what it lists, and Git matches only the end of names.
  const found = refs.split("\n").some((line) => line.split("\t")[1] === ref);
  if (!found) return { ...nothing, status: "missing" };

  await fetchBranch(gitDir, remote, ref, signal);
  const git = Git.isolated(gitDir, signal);
  const head = (await git.text(["rev-parse", "--verify", "result^{commit}"]))
    .trim();
  const { code } = await git.run(
    ["merge-base", "--is-ancestor", base, head],
    { allow: [1, 128] },
  );
  if (code !== 0) {
    throw new ResultError(
      `The branch "${branch}" does not start from the snapshot ${base}, so there is no safe way to apply it. Its work must be commits on top of the snapshot.`,
    );
  }
  const commits = Number(
    await git.text(["rev-list", "--count", `${base}..${head}`]),
  );
  const changes = await countedChanges(git, base, head);
  if (!changes.length) {
    return { ...nothing, status: "unchanged", head, commits };
  }
  return {
    status: "changed",
    base,
    head,
    commits,
    files: changes.map(({ path }) => path),
    count: changes.length,
    changes,
    raw: await patchOf(gitDir, base, head, maxPatchBytes, signal),
  };
}

/** Fetch one branch, and stop when the server sends too much. */
async function fetchBranch(
  gitDir: string,
  { url, token }: Remote,
  ref: string,
  signal: AbortSignal,
): Promise<void> {
  const full = new AbortController();
  const timer = setInterval(() => {
    folderSize(`${gitDir}/objects`).then((size) => {
      if (size <= MAX_FETCH_BYTES) return;
      full.abort(
        new ResultError(
          `The branch has more than ${MAX_FETCH_BYTES} bytes of history and files.`,
        ),
      );
    });
  }, 500);
  const limited = AbortSignal.any([signal, full.signal]);
  try {
    const git = await gitForRemote(gitDir, url, token, limited);
    await retry(limited, () =>
      git.run([
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--",
        url,
        `+${ref}:refs/heads/result`,
      ]));
  } catch (error) {
    if (!(error instanceof GitError) || !/fsck/i.test(error.stderr)) {
      throw error;
    }
    throw new ResultError(
      `Git refused the branch because it has broken or dangerous contents: ${
        clean(error.stderr, [token])
      }`,
    );
  } finally {
    clearInterval(timer);
  }
}

/** Size of a folder that Git is writing to. */
async function folderSize(path: string): Promise<number> {
  let size = 0;
  try {
    for await (const { name, isDirectory } of Deno.readDir(path)) {
      const child = `${path}/${name}`;
      size += isDirectory
        ? await folderSize(child)
        : (await Deno.lstat(child)).size;
    }
  } catch {
    // Git renamed or removed something while it was read.
  }
  return size;
}
