// SPDX-License-Identifier: MIT
/** Shapes Cloudflare returns and the records Swamp stores. @module */
import { z } from "npm:zod@4";

/** A plain JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** A plain JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;

/** What a token may do with one repo. */
export const ScopeSchema = z.enum(["read", "write"]);
/** What a token may do with one repo. */
export type Scope = z.output<typeof ScopeSchema>;

// What Cloudflare returns. Field names and patterns are from its published
// OpenAPI schema; only the fields used here are listed.

/** What every response starts with. */
export const EnvelopeSchema = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number(), message: z.string() })),
  result: z.unknown(),
  result_info: z.object({
    cursor: z.string().optional(),
    page: z.number().optional(),
    total_pages: z.number().optional(),
  }).nullish(),
});

/** A namespace. */
export const ApiNamespaceSchema = z.object({
  namespace: z.string(),
  jurisdiction: z.string(),
});

/** A repo. The reply to creating one leaves out everything optional. */
export const ApiRepoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  remote: z.string(),
  default_branch: z.string(),
  description: z.string().nullish(),
  read_only: z.boolean().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  last_push_at: z.string().nullish(),
});
/** A repo, as Cloudflare describes it. */
export type ApiRepo = z.output<typeof ApiRepoSchema>;

const tokenId = z.string().regex(/^[0-9a-zA-Z_-]{1,128}$/);

/** A listed token, without its secret. */
export const ApiTokenInfoSchema = z.object({ id: tokenId, scope: ScopeSchema });
/** A listed token, without its secret. */
export type ApiTokenInfo = z.output<typeof ApiTokenInfoSchema>;

/** A new token. */
export const ApiTokenSchema = ApiTokenInfoSchema.extend({
  // It is put in a header, so it must not be able to start another one.
  plaintext: z.string().regex(/^[\x21-\x7e]{1,4096}$/),
  expires_at: z.string(),
});
/** A new token. */
export type ApiToken = z.output<typeof ApiTokenSchema>;

// What Swamp stores.

const repoFields = {
  repo: z.string(),
  id: z.string().optional(),
  remote: z.string().optional().describe("Git URL, without credentials."),
  defaultBranch: z.string().optional(),
  description: z.string().optional(),
  readOnly: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastPushAt: z.string().optional(),
};

/** One repo, as last seen. */
export const RepoRecordSchema = z.object({
  ...repoFields,
  exists: z.boolean(),
  created: z.boolean().optional().describe(
    "From createRepo: false when the repo was there already.",
  ),
  deleted: z.boolean().optional().describe(
    "From deleteRepo: false when the repo was gone already.",
  ),
  checkedAt: z.iso.datetime(),
});
/** One repo, as last seen. */
export type RepoRecord = z.output<typeof RepoRecordSchema>;

/** Every repo of the namespace that matched. */
export const RepoListSchema = z.object({
  repos: z.array(z.object(repoFields)),
  count: z.number().int(),
  search: z.string().optional(),
  truncated: z.boolean().describe("true when there are more than were read."),
  checkedAt: z.iso.datetime(),
});

/** A token for one repo. */
export const TokenRecordSchema = z.object({
  repo: z.string(),
  remote: z.string(),
  scope: ScopeSchema,
  id: z.string(),
  token: z.string().meta({ sensitive: true }).describe(
    "Bearer token for Git. Swamp keeps it in a vault.",
  ),
  expiresAt: z.string(),
});

/** What revokeTokens did. */
export const RevocationSchema = z.object({
  repo: z.string(),
  scope: ScopeSchema.optional(),
  revoked: z.array(z.string()).describe("Ids of the tokens."),
  count: z.number().int(),
  revokedAt: z.iso.datetime(),
});

/** One path that differs, as Git reports it. */
export const ChangeSchema = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted", "renamed", "type-changed"]),
  from: z.string().optional().describe("Old path of a renamed file."),
});
/** One path that differs, as Git reports it. */
export type Change = z.output<typeof ChangeSchema>;

/** What sendCheckout sent. */
export const SnapshotSchema = z.object({
  repo: z.string(),
  repoId: z.string(),
  remote: z.string().describe("Git URL, without credentials."),
  commit: z.string().describe("The snapshot: a commit without a parent."),
  branch: z.string().describe("Branch that holds the snapshot."),
  resultBranch: z.string().describe(
    "Branch on which fetchResult looks for the work.",
  ),
  path: z.string().describe("The local directory."),
  base: z.object({
    commit: z.string().optional().describe("Missing before the first commit."),
    branch: z.string().optional().describe("Missing when HEAD is detached."),
    inProgress: z.enum(["merge", "rebase", "cherry-pick", "revert"]).optional(),
  }).describe("The local HEAD. It was not sent."),
  files: z.array(z.string()).describe("Every file that was sent."),
  count: z.number().int(),
  bytes: z.number().int().describe("Size of the files, uncompressed."),
  packBytes: z.number().int().describe("Size of the pack Git made of them."),
  uncommitted: z.array(ChangeSchema).describe(
    "Sent files that differ from the local HEAD.",
  ),
  conflicts: z.array(z.string()).describe(
    "Files sent with unresolved merge conflicts.",
  ),
  lfsPointers: z.array(z.string()).describe(
    "Files sent as a Git LFS pointer, without their content.",
  ),
  submodules: z.array(z.object({ path: z.string(), commit: z.string() }))
    .describe("Sent as a commit id only, without their files."),
  nestedRepositories: z.array(z.string()).describe(
    "Untracked Git repositories inside the directory. Not sent.",
  ),
  excluded: z.array(z.string()).describe("Left out by `exclude`."),
  allowedSecretFiles: z.array(z.string()).describe(
    "Files sent although their names look like secrets.",
  ),
  sentAt: z.iso.datetime(),
});
/** What sendCheckout sent. */
export type SnapshotRecord = z.output<typeof SnapshotSchema>;

/**
 * What fetchResult found. `files`, `raw`, `count`, and `base` mean the same as
 * in the `worktree_diff` result of `@swamp/git`.
 */
export const ResultSchema = z.object({
  repo: z.string(),
  branch: z.string(),
  status: z.enum(["missing", "unchanged", "changed"]).describe(
    "missing: nobody pushed the branch. unchanged: it has the same files as the snapshot.",
  ),
  base: z.string().describe("The snapshot commit."),
  head: z.string().optional().describe("The last commit of the branch."),
  commits: z.number().int().describe("Commits on top of the snapshot."),
  files: z.array(z.string()),
  count: z.number().int(),
  changes: z.array(ChangeSchema.extend({
    insertions: z.number().int().optional().describe("Missing when binary."),
    deletions: z.number().int().optional().describe("Missing when binary."),
  })),
  raw: z.string().describe("Patch for `git apply`, with binary files."),
  fetchedAt: z.iso.datetime(),
});
/** What fetchResult found. */
export type ResultRecord = z.output<typeof ResultSchema>;
