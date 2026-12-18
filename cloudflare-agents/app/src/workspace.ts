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
import { CodeError, PUSH_LIMITS, type Remote } from "./remote.ts";

/** The only directory the agent's tools reach. */
const ROOT = "/workspace";
const GIT_DIR = `${ROOT}/.git`;
/** Where Git's directory is while the agent works. */
const HIDDEN_GIT_DIR = "/git";

/** Name of the branch here when there is none to push to. */
const DETACHED = "review";

export const AUTHOR = {
  name: "Swamp agent",
  email: "agent@swamp-agents.invalid",
};

/** Tools of an agent that may only read. */
const READ_TOOLS = new Set(["read", "ls", "find", "grep"]);
/** Tools that may run again after a crash cut them off. */
const REPEATABLE = new Set(["read", "ls", "find", "grep", "write", "delete"]);

const INSTRUCTIONS =
  `You work on a checked-out Git repository in ${ROOT}. Your tools read, search, write, edit, and delete files in it. There is no shell, so you cannot run commands, tests, builds, or Git. When you finish, all your changes are committed and pushed for you, except files that .gitignore excludes. End with a short summary of what you changed, and say what still needs to be run or checked.`;

const READ_INSTRUCTIONS =
  `You look at a checked-out Git repository in ${ROOT}. Your tools read and search files in it, and nothing can change them. There is no shell.`;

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
  operationId: string;
  startCommit: string;
  /** Missing when the agent may only read. */
  branch?: string;
}

/** What a commit of the agent's work holds. */
export type CommitResult = Pick<
  CodeState,
  "changed" | "commit" | "changedFiles" | "changedFileCount"
>;

export const UNCHANGED: CommitResult = {
  changed: false,
  changedFiles: [],
  changedFileCount: 0,
};

/** Limits for what comes from a remote. */
export interface RemoteLimits {
  /** Most that one answer may have. */
  maxBytes: number;
  /** For one request with its answer. */
  timeoutMs: number;
}

/**
 * Where a session's code is checked out, and how the agent's work gets out.
 * Every step can be repeated after it was cut off.
 */
export interface CodePlace {
  readonly limits: RemoteLimits;
  /** Check out the start commit, in place of anything that was here. */
  clone(remote: Remote, target: CodeTarget): Promise<void>;
  /**
   * Commit the agent's changes on the start commit. Without a branch there can
   * be none, and this only makes sure that the agent had the code.
   */
  commit(target: CodeTarget, message: string): Promise<CommitResult>;
  /** Push the commit, unless an earlier attempt already did. */
  push(remote: Remote, target: CodeTarget, commit: string): Promise<void>;
  /** Delete the code, and all that is left of it. */
  clear(): Promise<void>;
}

/** Code in the Durable Object's own storage, for an agent that runs there. */
export class CodeWorkspace implements CodePlace {
  /**
   * Cloning takes about four times as much memory, and an object has 128 MB,
   * which it can share with others.
   */
  readonly limits = { maxBytes: 10 * 1_048_576, timeoutMs: 120_000 };
  readonly #workspace: Workspace;

  constructor(storage: DurableObjectStorage) {
    this.#workspace = new Workspace({ storage });
  }

  /** The agent's file tools, as a Pi extension. */
  extension(name: string, readOnly: boolean): Extension {
    const { tools, execute } = createPiTools({
      workspace: this.#workspace,
      root: ROOT,
      // No command backend is installed: Pi has file tools only.
      exec: { backends: {} },
      readonly: readOnly,
    });
    const offered = readOnly
      ? tools.filter((tool) => READ_TOOLS.has(tool.name))
      : tools;
    const instructions = readOnly ? READ_INSTRUCTIONS : INSTRUCTIONS;
    return {
      name,
      sections: [{ key: "workspace", render: () => instructions }],
      tools: offered.map((tool): ToolRegistration => ({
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

  async clone(
    remote: Remote,
    { startCommit, branch = DETACHED }: CodeTarget,
  ): Promise<void> {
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

  async commit(
    { startCommit, branch }: CodeTarget,
    message: string,
  ): Promise<CommitResult> {
    if (!branch) return UNCHANGED;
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
    if (changedFiles.length === 0) return UNCHANGED;
    await this.#checkFileSizes(changedFiles);
    const { oid } = await git.commit({ dir, message, author: AUTHOR });
    return {
      changed: true,
      commit: oid,
      changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES),
      changedFileCount: changedFiles.length,
    };
  }

  async push(
    remote: Remote,
    { branch }: CodeTarget,
  ): Promise<void> {
    const ref = refOf(branch!);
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

  async clear(): Promise<void> {
    for (const path of [ROOT, HIDDEN_GIT_DIR]) {
      await this.#workspace.fs.rm(path, { recursive: true, force: true });
    }
  }

  /** Refuse a changed file that Artifacts would not take in a push. */
  async #checkFileSizes(files: ChangedFile[]): Promise<void> {
    for (const { path, change } of files) {
      if (change === "deleted") continue;
      const stat = await this.#workspace.fs.lstat(`${ROOT}/${path}`);
      const problem = fileTooLarge(path, stat.size);
      if (problem) throw problem;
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

/** Refuse one file that is over Artifacts' 32 MiB file limit. */
export function fileTooLarge(
  path: string,
  size: number,
): CodeError | undefined {
  if (size <= PUSH_LIMITS.fileBytes) return undefined;
  const mib = (size / 1_048_576).toFixed(1);
  return new CodeError(
    "too_large",
    `The file ${path} is ${mib} MiB, and Artifacts allows ${
      PUSH_LIMITS.fileBytes / 1_048_576
    } MiB per file.`,
  );
}
