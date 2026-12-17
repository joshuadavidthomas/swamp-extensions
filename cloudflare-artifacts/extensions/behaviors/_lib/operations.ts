// SPDX-License-Identifier: MIT
/** What the added methods do. @module */
import { type ApiRepo, type ApiToken, type Scope } from "./schemas.ts";
import { ArtifactsApi, type Globals } from "./api.ts";
import { ArtifactsError, MismatchError, NotFoundError } from "./errors.ts";
import {
  type JsonRecord,
  type RepoRecord,
  RepoRecordSchema,
  type ResultRecord,
  type SnapshotRecord,
  SnapshotSchema,
} from "./schemas.ts";
import { takeSnapshot } from "./snapshot.ts";
import { clean, some } from "./text.ts";
import { fetchComparison, pushCommit } from "./transfer.ts";

/** Reference to stored data. */
export interface DataHandle {
  name: string;
  version?: number;
}

/** What a method returns to Swamp. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** The parts of Swamp's method context this extension uses. */
export interface MethodContext {
  globalArgs: Globals;
  signal: AbortSignal;
  logger: {
    info(message: string, properties?: JsonRecord): void;
    warning(message: string, properties?: JsonRecord): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: JsonRecord,
  ): Promise<DataHandle>;
  readResource(name: string): Promise<JsonRecord | null>;
}

const now = () => new Date().toISOString();

/** Describe a repo in Swamp's own words. */
function describe(repo: ApiRepo) {
  return {
    repo: repo.name,
    id: repo.id,
    remote: repo.remote,
    defaultBranch: repo.default_branch,
    description: repo.description ?? undefined,
    readOnly: repo.read_only,
    createdAt: repo.created_at,
    updatedAt: repo.updated_at,
    lastPushAt: repo.last_push_at ?? undefined,
  };
}

async function saveRepo(
  ctx: MethodContext,
  name: string,
  record: Omit<RepoRecord, "repo" | "checkedAt">,
): Promise<MethodResult> {
  const handle = await ctx.writeResource("repo", `repo-${name}`, {
    ...record,
    repo: name,
    checkedAt: now(),
  });
  return { dataHandles: [handle] };
}

/** Create a repo or adopt the one that is there. */
export async function createRepo(
  args: { repo: string; description?: string; defaultBranch?: string },
  ctx: MethodContext,
): Promise<MethodResult> {
  const { repo: name, description, defaultBranch } = args;
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  await api.checkJurisdiction();
  const { repo, created } = await api.createRepo({
    name,
    description,
    defaultBranch,
  });
  if (defaultBranch && repo.default_branch !== defaultBranch) {
    throw new MismatchError(
      `The repo "${name}" exists already, with the default branch "${
        clean(repo.default_branch)
      }" instead of "${defaultBranch}".`,
    );
  }
  ctx.logger.info(created ? "Created repo {name}" : "Adopted repo {name}", {
    name,
  });
  return await saveRepo(ctx, name, {
    ...describe(repo),
    exists: true,
    created,
  });
}

/** Read one repo. */
export async function getRepo(
  { repo: name, allowMissing }: { repo: string; allowMissing: boolean },
  ctx: MethodContext,
): Promise<MethodResult> {
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  const repo = await api.findRepo(name);
  if (repo) {
    return await saveRepo(ctx, name, { ...describe(repo), exists: true });
  }
  const result = await saveRepo(ctx, name, { exists: false });
  if (allowMissing) return result;
  throw new NotFoundError(
    `There is no repo "${name}" in the namespace "${api.namespace}".`,
  );
}

/** List the repos of the namespace. */
export async function listRepos(
  { search }: { search?: string },
  ctx: MethodContext,
): Promise<MethodResult> {
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  const { repos, truncated } = await api.listRepos(search);
  const handle = await ctx.writeResource("repoList", "repos", {
    repos: repos.map(describe),
    count: repos.length,
    search,
    truncated,
    checkedAt: now(),
  });
  return { dataHandles: [handle] };
}

/** Delete a repo, once it is known to be the expected one. */
export async function deleteRepo(
  { repo: name, id }: { repo: string; id?: string },
  ctx: MethodContext,
): Promise<MethodResult> {
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  const recorded = RepoRecordSchema.safeParse(
    await ctx.readResource(`repo-${name}`),
  ).data;
  const expected = id ?? recorded?.id;
  const repo = await api.findRepo(name);
  if (!repo) {
    return await saveRepo(ctx, name, {
      id: expected,
      exists: false,
      deleted: false,
    });
  }
  if (!expected) {
    throw new MismatchError(
      `Nothing is recorded about the repo "${name}". Run getRepo and look at it first, or give its id.`,
    );
  }
  if (repo.id !== expected) {
    throw new MismatchError(
      `The repo "${name}" is not the recorded one: its id is "${
        clean(repo.id)
      }", not "${expected}". Run getRepo and look at it first.`,
    );
  }
  const deleted = await api.deleteRepo(name);
  ctx.logger.info("Deleted repo {name}", { name });
  return await saveRepo(ctx, name, { id: expected, exists: false, deleted });
}

/** Make a token to hand to someone else. */
export async function createToken(
  args: { repo: string; scope: Scope; ttlSeconds: number },
  ctx: MethodContext,
): Promise<MethodResult> {
  const { repo: name, scope, ttlSeconds } = args;
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  const { remote } = await api.getRepo(name);
  const token = await api.createToken(name, scope, ttlSeconds);
  try {
    const handle = await ctx.writeResource(
      "repoToken",
      `token-${name}-${scope}`,
      {
        repo: name,
        remote,
        scope,
        id: token.id,
        token: token.plaintext,
        expiresAt: token.expires_at,
      },
    );
    return { dataHandles: [handle] };
  } catch (error) {
    // Without the record, nobody could use it.
    await discard(api, token, ctx);
    throw error;
  }
}

/** Revoke the active tokens of a repo. */
export async function revokeTokens(
  { repo: name, scope }: { repo: string; scope?: Scope },
  ctx: MethodContext,
): Promise<MethodResult> {
  const api = new ArtifactsApi(ctx.globalArgs, ctx.signal);
  const active = async () =>
    (await api.listTokens(name))
      .filter((token) => !scope || token.scope === scope);
  const revoked: string[] = [];
  const unknown = new Set<string>();
  for (const { id } of await active()) {
    if (await api.revokeToken(id)) revoked.push(id);
    else unknown.add(id);
  }
  if (unknown.size) {
    const left = (await active()).filter(({ id }) => unknown.has(id));
    if (left.length) {
      throw new ArtifactsError(
        `Cloudflare lists these tokens as active but cannot find them to revoke: ${
          some(left.map(({ id }) => id))
        }. Run revokeTokens again in a minute.`,
      );
    }
  }
  const handle = await ctx.writeResource("revocation", `revocation-${name}`, {
    repo: name,
    scope,
    revoked,
    count: revoked.length,
    revokedAt: now(),
  });
  return { dataHandles: [handle] };
}

/** Revoke a token of our own. It expires soon, so a failure is no more than a warning. */
async function discard(
  api: ArtifactsApi,
  { id, expires_at: expiresAt }: ApiToken,
  { signal, logger }: MethodContext,
): Promise<void> {
  // After a cancellation, Swamp waits only about 4 seconds.
  const limit = AbortSignal.timeout(signal.aborted ? 3_000 : 15_000);
  const revoked = await api.revokeToken(id, limit).catch(() => false);
  if (!revoked) {
    logger.warning(
      "Could not revoke the temporary token {id}. It expires at {expiresAt}",
      { id, expiresAt },
    );
  }
}

interface Work {
  api: ArtifactsApi;
  workDir: string;
  signal: AbortSignal;
  /** Use a token that is revoked afterwards and is never stored. */
  withToken<T>(
    repo: string,
    scope: Scope,
    use: (token: string) => Promise<T>,
  ): Promise<T>;
}

/** Work with a time limit and a temporary folder that is always deleted. */
async function withWorkspace<T>(
  ctx: MethodContext,
  timeoutMs: number,
  work: (tools: Work) => Promise<T>,
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  const api = new ArtifactsApi(ctx.globalArgs, signal);
  const created = await Deno.makeTempDir({ prefix: "swamp-artifacts-" });
  try {
    return await work({
      api,
      signal,
      workDir: await Deno.realPath(created),
      withToken: async (repo, scope, use) => {
        const ttl = Math.max(60, Math.ceil(timeoutMs / 1_000)) + 60;
        const token = await api.createToken(repo, scope, ttl);
        try {
          return await use(token.plaintext);
        } finally {
          await discard(api, token, { ...ctx, signal });
        }
      },
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!timeout.aborted) throw error;
    throw new ArtifactsError(`It did not finish in ${timeoutMs} ms.`);
  } finally {
    await Deno.remove(created, { recursive: true });
  }
}

/** Send a local checkout as one commit. */
export async function sendCheckout(
  args: {
    repo: string;
    path: string;
    exclude: string[];
    allowSecretFiles: string[];
    timeoutMs: number;
  },
  ctx: MethodContext,
): Promise<MethodResult> {
  const { repo: name, path, exclude, allowSecretFiles, timeoutMs } = args;
  const record = await withWorkspace(ctx, timeoutMs, async (work) => {
    const { api, signal, workDir, withToken } = work;
    await api.checkJurisdiction();
    const repo = await api.getRepo(name);
    if (repo.read_only) {
      throw new MismatchError(`The repo "${name}" is read-only.`);
    }
    const { gitDir, ...snapshot } = await takeSnapshot({
      path,
      exclude,
      allowSecretFiles,
      workDir,
      signal,
    });
    report(snapshot, ctx);
    // Every snapshot has branches of its own, so that an old result can never
    // be taken for the result of a new snapshot.
    const suffix = snapshot.commit.slice(0, 12);
    const branch = `snapshot/${suffix}`;
    await withToken(name, "write", (token) =>
      pushCommit(
        gitDir,
        { url: repo.remote, token },
        snapshot.commit,
        branch,
        signal,
      ));
    return {
      ...snapshot,
      repo: name,
      repoId: repo.id,
      remote: repo.remote,
      branch,
      resultBranch: `result/${suffix}`,
      count: snapshot.files.length,
      sentAt: now(),
    } satisfies SnapshotRecord;
  });
  const handle = await ctx.writeResource(
    "snapshot",
    `snapshot-${name}`,
    record,
  );
  return { dataHandles: [handle] };
}

/** Say what is about to be sent, and what surprises there are. */
function report(
  snapshot: Pick<
    SnapshotRecord,
    | "allowedSecretFiles"
    | "base"
    | "conflicts"
    | "files"
    | "lfsPointers"
    | "nestedRepositories"
    | "submodules"
    | "uncommitted"
  >,
  { logger }: MethodContext,
): void {
  logger.info("Sending {files} files, {uncommitted} of them uncommitted", {
    files: snapshot.files.length,
    uncommitted: snapshot.uncommitted.length,
  });
  const notes: [string, readonly string[]][] = [
    [
      "Sending files whose names look like secrets",
      snapshot.allowedSecretFiles,
    ],
    ["Sending files with merge conflicts", snapshot.conflicts],
    ["Sending Git LFS pointers without their content", snapshot.lfsPointers],
    [
      "Not sending the files of submodules",
      snapshot.submodules.map(({ path }) => path),
    ],
    ["Not sending nested repositories", snapshot.nestedRepositories],
  ];
  for (const [note, paths] of notes) {
    if (paths.length) {
      logger.warning(`${note}: {paths}`, { paths: some(paths) });
    }
  }
}

/** Fetch what was made of a snapshot. */
export async function fetchResult(
  args: {
    repo: string;
    branch?: string;
    maxPatchBytes: number;
    timeoutMs: number;
  },
  ctx: MethodContext,
): Promise<MethodResult> {
  const { repo: name, maxPatchBytes, timeoutMs } = args;
  const snapshot = SnapshotSchema.safeParse(
    await ctx.readResource(`snapshot-${name}`),
  ).data;
  if (!snapshot) {
    throw new ArtifactsError(
      `No snapshot is recorded for the repo "${name}". Run sendCheckout first.`,
    );
  }
  const branch = args.branch ?? snapshot.resultBranch;
  const record = await withWorkspace(ctx, timeoutMs, async (work) => {
    const { api, signal, workDir, withToken } = work;
    const repo = await api.getRepo(name);
    if (repo.id !== snapshot.repoId) {
      throw new MismatchError(
        `The repo "${name}" is not the one that the snapshot was sent to.`,
      );
    }
    const comparison = await withToken(
      name,
      "read",
      (token) =>
        fetchComparison({
          remote: { url: repo.remote, token },
          base: snapshot.commit,
          branch,
          maxPatchBytes,
          workDir,
          signal,
        }),
    );
    return {
      ...comparison,
      repo: name,
      branch,
      fetchedAt: now(),
    } satisfies ResultRecord;
  });
  ctx.logger.info("Result branch {branch}: {status}, {count} files", {
    branch,
    status: record.status,
    count: record.count,
  });
  const handle = await ctx.writeResource("result", `result-${name}`, record);
  return { dataHandles: [handle] };
}
