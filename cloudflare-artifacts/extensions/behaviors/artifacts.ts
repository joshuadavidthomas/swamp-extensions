// SPDX-License-Identifier: MIT
/**
 * Adds repos, tokens, and code transfer to Swamp's own type for Cloudflare
 * Artifacts namespaces. A local checkout goes out as one commit, with its
 * uncommitted files, and somebody else's work on it comes back as a patch. The
 * checkout itself is never changed.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  createRepo,
  createToken,
  deleteRepo,
  fetchResult,
  getRepo,
  listRepos,
  revokeTokens,
  sendCheckout,
} from "./_lib/operations.ts";
import {
  RepoListSchema,
  RepoRecordSchema,
  ResultSchema,
  RevocationSchema,
  SnapshotSchema,
  TokenRecordSchema,
} from "./_lib/schemas.ts";

// No method has the kind "delete": after one of those, Swamp marks all records
// of the behavior as deleted, also those of other repos.
const methods = {
  createRepo: {
    description: "Create a repo, or adopt the one that has the name already",
    kind: "create",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo.",
      ),
      description: z.string().max(1024).optional().describe(
        "Used only when the repo is new.",
      ),
      defaultBranch: z.string().max(256).regex(
        /^(?!.*\.\.)[a-zA-Z0-9]([a-zA-Z0-9._/-]*[a-zA-Z0-9_-])?$/,
      ).optional().describe(
        "Default branch. Fails when an existing repo has another one.",
      ),
    }),
    execute: createRepo,
  },
  getRepo: {
    description: "Read a repo and record what it is",
    kind: "read",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo.",
      ),
      allowMissing: z.boolean().default(false).describe(
        "Succeed and record exists: false when there is no such repo.",
      ),
    }),
    execute: getRepo,
  },
  listRepos: {
    description: "List the repos of the namespace",
    kind: "list",
    arguments: z.object({
      search: z.string().min(1).max(256).optional().describe(
        "Text that Cloudflare looks for in the repos.",
      ),
    }),
    execute: listRepos,
  },
  deleteRepo: {
    description: "Delete a repo, if it is still the recorded one",
    kind: "action",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo.",
      ),
      id: z.string().min(1).max(128).optional().describe(
        "Expected id. Defaults to the one that createRepo or getRepo recorded.",
      ),
    }),
    execute: deleteRepo,
  },
  createToken: {
    description: "Make a short-lived Git token for one repo, kept in a vault",
    kind: "create",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo.",
      ),
      scope: z.enum(["read", "write"]).default("read").describe(
        "write also allows pushing.",
      ),
      ttlSeconds: z.number().int().min(60).max(86_400).default(3_600)
        .describe("How long the token works."),
    }),
    execute: createToken,
  },
  revokeTokens: {
    description: "Revoke every active token of a repo",
    kind: "action",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo.",
      ),
      scope: z.enum(["read", "write"]).optional().describe(
        "Revoke only tokens with this scope.",
      ),
    }),
    execute: revokeTokens,
  },
  sendCheckout: {
    description:
      "Send a local Git checkout with its uncommitted and untracked files",
    kind: "action",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of an existing repo.",
      ),
      path: z.string().min(1).describe(
        "Absolute path of the checkout's top folder.",
      ),
      exclude: z.array(z.string().min(1)).default([]).describe(
        "Files and folders to leave out, relative to path. Not patterns.",
      ),
      allowSecretFiles: z.array(z.string().min(1)).default([]).describe(
        "Files and folders to send although their names look like secrets.",
      ),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000)
        .describe("Limit for the whole method."),
    }),
    execute: sendCheckout,
  },
  fetchResult: {
    description:
      "Fetch the work on the last sent checkout and record it as a patch",
    kind: "action",
    arguments: z.object({
      repo: z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).describe(
        "Name of the repo that sendCheckout sent to.",
      ),
      branch: z.string().max(256).regex(
        /^(?!.*(\.\.|\/\/|\/\.|\.lock(\/|$)))[a-zA-Z0-9]([a-zA-Z0-9._/-]*[a-zA-Z0-9_-])?$/,
      ).optional().describe(
        "Branch with the work. Defaults to the snapshot's resultBranch.",
      ),
      maxPatchBytes: z.number().int().min(1).max(67_108_863)
        .default(16_777_216).describe("Fail when the patch is larger."),
      timeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000)
        .describe("Limit for the whole method."),
    }),
    execute: fetchResult,
  },
};

rejectUnknownArguments(methods);

/** Adds repo, token, and code transfer methods to Artifacts namespaces. */
export const extension = {
  type: "@swamp/cloudflare/artifacts/namespaces",
  resources: {
    repo: {
      description: "A repo, as last seen",
      schema: RepoRecordSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    repoList: {
      description: "The repos of the namespace",
      schema: RepoListSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    repoToken: {
      description: "A Git token for one repo",
      schema: TokenRecordSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    revocation: {
      description: "The tokens that revokeTokens revoked",
      schema: RevocationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    snapshot: {
      description: "A sent checkout, and where its result is expected",
      schema: SnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    result: {
      description: "The work on a sent checkout, as a patch",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: [methods],
};
