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
import {
  ContainerBackend,
  type ContainerHostHolder,
} from "@cloudflare/computer/backends/container";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import { createGitClient, type GitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { z } from "zod";
import {
  type ChangedFile,
  type CodeState,
  MAX_CHANGED_FILES,
} from "./protocol.ts";
import { CodeError, PUSH_LIMITS, pushProblem } from "./remote.ts";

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

/** Backend ids shared with the Workspace and the exec tool. */
const CODEMODE = "codemode";
const WORKER_SHELL = "worker-shell";
const CONTAINER = "container-shell";

/** What the model reads to pick the cheapest backend that fits. */
const EXEC_BACKENDS = {
  [CODEMODE]: {
    description:
      "Use this first for JavaScript and Git work: it runs an ECMAScript module against the workspace in an isolated Worker, with node:fs/promises and codemode:git. No container starts.",
  },
  [WORKER_SHELL]: {
    description:
      "Use this next for ordinary shell commands such as cat, grep, sed, awk, jq, find, and text transformations: a fast just-bash shell in a Worker, also with no container.",
  },
  [CONTAINER]: {
    description:
      "Use this only when you need a real Linux environment: real binaries, package installs, tests, and builds. It starts a full Linux container, so prefer codemode or worker-shell when either can do the job.",
  },
} as const;

const INSTRUCTIONS =
  `You work on a checked-out Git repository in ${ROOT}. Your tools read, search, write, edit, and delete files in it. For commands, use the exec tool's cheapest backend that can do the job: codemode for JavaScript and Git work, worker-shell for ordinary shell commands, and container-shell only for real binaries, package installs, tests, and builds. Git's directory is hidden while you work; when you finish, all your changes are committed and pushed for you, except files that .gitignore excludes. End with a short summary of what you changed, and say what still needs to be run or checked.`;

const READ_INSTRUCTIONS =
  `You look at a checked-out Git repository in ${ROOT}. Your tools only read and search files in it, and nothing can change them.`;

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
export interface GitLimits {
  /** Most that one answer may have. */
  maxBytes: number;
  /** For one request with its answer. */
  timeoutMs: number;
}

/** What one clone or push needs: where the repo is, its token, and cancellation. */
export interface GitRemote {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

/**
 * Where a session's code is checked out, and how the agent's work gets out.
 * Every step can be repeated after it was cut off.
 */
export interface CodePlace {
  readonly limits: GitLimits;
  /** Check out the start commit, in place of anything that was here. */
  clone(remote: GitRemote, target: CodeTarget): Promise<void>;
  /**
   * Commit the agent's changes on the start commit. Without a branch there can
   * be none, and this only makes sure that the agent had the code.
   */
  commit(target: CodeTarget, message: string): Promise<CommitResult>;
  /** Push the commit to the result branch. */
  push(remote: GitRemote, target: CodeTarget): Promise<void>;
  /** Delete the code, and all that is left of it. */
  clear(): Promise<void>;
}

/** What the Workspace's backends come from. */
export interface CodeWorkspaceOptions {
  storage: DurableObjectStorage;
  loader: WorkerLoader;
  ctx: DurableObjectState;
  /** The object that owns the Durable Object's container. */
  container: () => ContainerHostHolder;
}

/** Code in the Durable Object's own storage, for an agent that runs there. */
export class CodeWorkspace implements CodePlace {
  /**
   * Cloning takes about four times as much memory, and an object has 128 MB,
   * which it can share with others.
   */
  readonly limits = { maxBytes: 10 * 1_048_576, timeoutMs: 120_000 };
  readonly #workspace: Workspace;
  readonly #container: ContainerBackend;

  constructor(options: CodeWorkspaceOptions) {
    const { storage, loader, ctx, container } = options;
    const workspaceRef = { binding: "PiAgent", id: ctx.id.toString() };
    this.#container = new ContainerBackend({
      id: CONTAINER,
      container,
      workspace: workspaceRef,
      egress: { mode: "direct" },
    });
    this.#workspace = new Workspace({
      storage,
      git: createGitClient(),
      backends: [
        new CodemodeBackend({
          id: CODEMODE,
          loader,
          root: ROOT,
          modules: { "codemode:git": createGitModule() },
        }),
        new WorkerShellBackend({
          id: WORKER_SHELL,
          loader,
          workspace: workspaceRef,
          ctx,
        }),
        this.#container,
      ],
    });
  }

  /** The stubs an in-Worker shell runs against. */
  async workspaceStub() {
    await this.#workspace.ready();
    return this.#workspace.stub();
  }

  /** A request that the running container's egress loop routed back here. */
  handleFetch(request: Request): Promise<Response> {
    return this.#container.handleFetch(request);
  }

  /** The agent's file tools, as a Pi extension. */
  extension(name: string, readOnly: boolean): Extension {
    const { tools, execute } = createPiTools({
      workspace: this.#workspace,
      root: ROOT,
      exec: { backends: readOnly ? {} : EXEC_BACKENDS },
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
    remote: GitRemote,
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
      headers: remote.headers,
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
    remote: GitRemote,
    { branch }: CodeTarget,
  ): Promise<void> {
    const ref = refOf(branch!);
    try {
      await this.#git(remote).push({
        dir: ROOT,
        url: remote.url,
        ref,
        remoteRef: ref,
        headers: remote.headers,
      });
    } catch (error) {
      const refusal = GitRefusal.safeParse(error).data?.cause.data
        .prettyDetails;
      if (refusal === undefined) throw error;
      throw new CodeError(
        "failed",
        `The remote refused the push: ${refusal}`,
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
  #git(remote?: GitRemote): GitClient {
    const offline = () => Promise.reject(new Error("Not connected"));
    return createGitClient({ fetch: remote ? this.#fetch(remote) : offline })({
      ws: this.#workspace,
    });
  }

  /** The Git client's HTTP requests: the token, limits, and timeout. */
  #fetch(remote: GitRemote): typeof fetch {
    const { signal } = remote;
    const { maxBytes, timeoutMs } = this.limits;
    return async (input, init = {}) => {
      const url = String(input);
      const headers = new Headers(init.headers);
      let body: ArrayBuffer | undefined;
      if (init.method === "POST") {
        body = await new Response(init.body).arrayBuffer();
        if (url.endsWith("/git-receive-pack")) {
          const problem = pushProblem(body);
          if (problem) throw problem;
        }
      }
      let response: Response;
      try {
        response = await fetch(url, {
          method: body ? "POST" : undefined,
          headers,
          body: body ?? null,
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new CodeError(
          "failed",
          `The remote could not be reached: ${detail}`,
          true,
        );
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw problemOf(response.status);
      }
      if (url.endsWith("/info/refs?service=git-upload-pack")) {
        const refs = new Uint8Array(await response.arrayBuffer());
        return new Response(withHead(refs), {
          status: response.status,
          headers: response.headers,
        });
      }
      if (url.includes("/info/refs?service=")) {
        return this.#limited(
          response,
          maxBytes,
          "The remote's list of branches",
        );
      }
      if (
        url.endsWith("/git-upload-pack") ||
        url.endsWith("/git-receive-pack")
      ) {
        return this.#limited(
          response,
          maxBytes,
          "The commit, as Git packs it,",
        );
      }
      return response;
    };
  }

  /** The same response, with a body that fails once it is too long. */
  #limited(response: Response, limit: number, what: string): Response {
    if (!response.body) return response;
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > limit) {
            controller.error(
              new CodeError(
                "too_large",
                `${what} is over the limit of ${limit / 1_048_576} MiB.`,
              ),
            );
          } else {
            controller.enqueue(chunk);
          }
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      headers: response.headers,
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

function problemOf(status: number): CodeError {
  const message = status >= 300 && status < 400
    ? `The remote redirects elsewhere (${status}). Use its final address.`
    : status === 401 || status === 403
    ? `The remote refused the token (${status}). It may have expired, or not allow this.`
    : status === 404
    ? "The remote has no such repository, or the token does not cover it (404)."
    : status === 413
    ? "The remote refused the push as too large (413)."
    : `The remote answered with status ${status}.`;
  return new CodeError(
    "failed",
    message,
    status === 408 || status === 429 || status >= 500,
  );
}

/** The refs a Git server lists, by full name. An empty repository has none. */
function parseRefs(body: Uint8Array): Map<string, string> {
  const refs = new Map<string, string>();
  // Each line is `<4 hex digits of length><id> <ref>[\0<capabilities>]\n`.
  const line = /^(?:0000)?[0-9a-f]{4}([0-9a-f]{40}) ([^\0\n]+)/;
  for (const part of new TextDecoder().decode(body).split("\n")) {
    const [, id, ref] = line.exec(part) ?? [];
    if (id && ref && ref !== "capabilities^{}") refs.set(ref, id);
  }
  return refs;
}

/**
 * Add a HEAD to a list of refs that has none, as when the default branch was
 * never pushed. Without it Computer's Git fails to clone with "Could not find
 * HEAD.", though it needs none.
 */
function withHead(body: Uint8Array): Uint8Array {
  const refs = parseRefs(body);
  const [id] = refs.values();
  if (!id || refs.has("HEAD")) return body;
  const end = new TextEncoder().encode(`0032${id} HEAD\n0000`);
  const list = new Uint8Array(body.length - 4 + end.length);
  // The list ends with `0000`.
  list.set(body.subarray(0, -4));
  list.set(end, body.length - 4);
  return list;
}
