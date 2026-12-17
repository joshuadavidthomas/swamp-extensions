// SPDX-License-Identifier: MIT
/**
 * The files an agent works on: a checked-out commit in a Cloudflare Computer
 * workspace, which lives in the object's own storage.
 *
 * Git's directory is out of the agent's reach while the agent works. So nothing
 * it does can damage the repository or change what its work is compared with.
 *
 * @module
 */
import { Workspace } from "@cloudflare/computer";
import { createGitClient, type GitClient } from "@cloudflare/computer/git";
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { z } from "zod";
import {
  type ChangedFile,
  type CodeState,
  MAX_CHANGED_FILES,
} from "./protocol.ts";
import { CodeError, type Remote } from "./remote.ts";

/** The only directory the agent's tools reach. */
const ROOT = "/workspace";
const GIT_DIR = `${ROOT}/.git`;
/** Where Git's directory is while the agent works. */
const HIDDEN_GIT_DIR = "/git";

const AUTHOR = { name: "Swamp agent", email: "agent@swamp-agents.invalid" };

/** Tools that may run again after a crash cut them off. */
const REPEATABLE = new Set(["read", "ls", "find", "grep", "write", "delete"]);

const INSTRUCTIONS =
  `You work on a checked-out Git repository in ${ROOT}. Your tools read, search, write, edit, and delete files in it. There is no shell, so you cannot run commands, tests, builds, or Git. When you finish, all your changes are committed and pushed for you, except files that .gitignore excludes. End with a short summary of what you changed, and say what still needs to be run or checked.`;

const CHANGES = { A: "added", M: "modified", D: "deleted" } as const;

/** The remote took the push and then refused it, for example in a hook. */
const GitRefusal = z.object({
  cause: z.object({
    code: z.literal("GitPushError"),
    data: z.object({ prettyDetails: z.string() }),
  }),
});

const refOf = (branch: string): string => `refs/heads/${branch}`;

/** What to clone and where to push. */
export interface CodeTarget {
  startCommit: string;
  branch: string;
}

/** What a commit of the agent's work holds. */
export type CommitResult = Pick<
  CodeState,
  "changed" | "commit" | "changedFiles" | "changedFileCount"
>;

/** The checked-out code of one session. */
export class CodeWorkspace {
  readonly #workspace: Workspace;

  constructor(storage: DurableObjectStorage) {
    this.#workspace = new Workspace({ storage });
  }

  /** The agent's file tools, as a Pi extension. */
  extension(name: string): Extension {
    const { tools, execute } = createPiTools({
      workspace: this.#workspace,
      root: ROOT,
      // Running commands needs a backend, such as a container.
      exec: { backends: {} },
    });
    return {
      name,
      sections: [{ key: "workspace", render: () => INSTRUCTIONS }],
      tools: tools.map((tool): ToolRegistration => ({
        ...tool,
        replay: REPEATABLE.has(tool.name) ? "safe" : "unsafe",
        async execute(args, { callId }, { abortSignal }) {
          const { content, isError } = await execute(
            { id: callId, name: tool.name, arguments: args },
            { abortSignal },
          );
          return { output: content, isError };
        },
      })),
    };
  }

  /** Check out the start commit, in place of anything that was here. */
  async clone(remote: Remote, target: CodeTarget): Promise<void> {
    const { startCommit, branch } = target;
    await checkBranch(remote, target);
    await this.clear();

    const git = this.#git(remote);
    const dir = ROOT;
    await git.init({ dir, defaultBranch: "main" });
    // Git needs a place for what it fetches. The remote's address stays out.
    await git.configSet({
      dir,
      path: "remote.origin.fetch",
      value: "+refs/heads/*:refs/remotes/origin/*",
    });
    await git.fetch({
      dir,
      url: remote.url,
      ref: startCommit,
      depth: 1,
      singleBranch: true,
      tags: false,
    });
    await this.#pointAt(git, branch, startCommit);
    await git.checkout({ dir, ref: refOf(branch), force: true });
    // Git tells a changed file by its size and its time in whole seconds, so
    // no change may happen in the second of the checkout.
    await scheduler.wait(1_000 - Date.now() % 1_000 + 10);
    await this.#workspace.fs.rename(GIT_DIR, HIDDEN_GIT_DIR);
  }

  /** Commit the agent's changes on the start commit. Safe to repeat. */
  async commit(
    { startCommit, branch }: CodeTarget,
    message: string,
  ): Promise<CommitResult> {
    const { fs } = this.#workspace;
    if (await this.#exists(HIDDEN_GIT_DIR)) {
      await fs.rm(GIT_DIR, { recursive: true, force: true });
      await fs.mkdir(ROOT, { recursive: true });
      await fs.rename(HIDDEN_GIT_DIR, GIT_DIR);
    }
    const git = this.#git();
    const dir = ROOT;
    await this.#pointAt(git, branch, startCommit);
    await git.add({ dir, all: true, paths: [] });
    const changedFiles = (await git.status({ dir })).flatMap(
      ({ path, index }): ChangedFile[] =>
        index === " " ? [] : [{ path, change: CHANGES[index] }],
    );
    if (changedFiles.length === 0) {
      return { changed: false, changedFiles, changedFileCount: 0 };
    }
    const { oid } = await git.commit({ dir, message, author: AUTHOR });
    return {
      changed: true,
      commit: oid,
      changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES),
      changedFileCount: changedFiles.length,
    };
  }

  /** Push the commit, unless an earlier attempt already did. */
  async push(
    remote: Remote,
    target: CodeTarget,
    commit: string,
  ): Promise<void> {
    if (await checkBranch(remote, target, commit) === commit) return;
    const ref = refOf(target.branch);
    try {
      await this.#git(remote).push({
        dir: ROOT,
        url: remote.url,
        ref,
        remoteRef: ref,
      });
    } catch (error) {
      const refusal = GitRefusal.safeParse(error).data?.cause.data
        .prettyDetails;
      if (refusal === undefined) throw error;
      throw new CodeError(
        "failed",
        `The remote refused the push: ${remote.scrub(refusal)}`,
      );
    }
  }

  /** Delete the code. */
  async clear(): Promise<void> {
    for (const path of [ROOT, HIDDEN_GIT_DIR]) {
      await this.#workspace.fs.rm(path, { recursive: true, force: true });
    }
  }

  async #exists(path: string): Promise<boolean> {
    return await this.#workspace.provider().exists(path);
  }

  /** Make `branch` the current branch, at `commit`. */
  async #pointAt(git: GitClient, branch: string, commit: string) {
    const ref = refOf(branch);
    const [dir, force] = [ROOT, true];
    await git.updateRef({ dir, ref, value: commit, force });
    await git.updateRef({
      dir,
      ref: "HEAD",
      value: ref,
      symbolic: true,
      force,
    });
  }

  /** A client of its own per step: it keeps packs in memory. */
  #git(remote?: Remote): GitClient {
    const offline = () => Promise.reject(new Error("Not connected"));
    return createGitClient({ fetch: remote?.fetch ?? offline })({
      ws: this.#workspace,
    });
  }
}

/**
 * Refuse a result branch that has someone else's commit. Returns the commit it
 * has, which is the start commit or `ours`, or nothing if there is no branch.
 */
async function checkBranch(
  remote: Remote,
  { startCommit, branch }: CodeTarget,
  ours?: string,
): Promise<string | undefined> {
  const current = (await remote.refs()).get(refOf(branch));
  if (!current || current === startCommit || current === ours) return current;
  throw new CodeError(
    "branch_exists",
    `The branch ${branch} already exists at ${current}, which this run did not make. It is left as it is.`,
  );
}
