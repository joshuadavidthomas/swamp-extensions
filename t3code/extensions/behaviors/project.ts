// SPDX-License-Identifier: MIT
/**
 * Registers, clones, and configures T3 Code projects, and lists their
 * worktrees.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type BehaviorContext,
  callAndStore,
  type DataHandle,
  now,
} from "./_lib/behavior.ts";
import { withoutUserInfo } from "./_lib/redact.ts";
import { slugify } from "./_lib/prompts.ts";
import { JsonObject } from "./_lib/schemas.ts";

type Args = Record<string, unknown>;

// The locator is left out: its remote URL may carry a credential.
const Repository = z.object({
  canonicalKey: z.string(),
  displayName: z.string().optional(),
  provider: z.string().optional(),
  webUrl: z.string().transform(withoutUserInfo).optional(),
});
// The local command reports only the id, title, and sometimes the folder.
const Project = z.object({
  id: z.string(),
  title: z.string(),
  workspaceRoot: z.string().nullable().default(null),
  repositoryIdentity: Repository.nullish(),
  defaultModelSelection: JsonObject.nullish(),
  defaultThreadEnvMode: z.string().nullish(),
  autoPull: z.boolean().optional(),
  faviconPath: z.string().nullish(),
  projectIcon: JsonObject.nullish(),
  scripts: z.array(JsonObject).optional(),
  trackedFolders: z.array(z.object({
    path: z.string(),
    name: z.string(),
    discovered: z.boolean().optional(),
  })).optional(),
  pinnedAt: z.string().nullish(),
  archivedAt: z.string().nullish(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  commitError: z.string().optional(),
});
const ListResult = z.object({
  projects: z.array(Project),
  nextCursor: z.number().nullable(),
});
const CloneResult = z.object({
  cwd: z.string(),
  remoteUrl: z.string().transform(withoutUserInfo),
  repository: z.object({
    provider: z.string(),
    nameWithOwner: z.string(),
    url: z.string().transform(withoutUserInfo),
  }).nullable(),
});
const RefsResult = z.object({
  refs: z.array(z.object({
    name: z.string(),
    isRemote: z.boolean().optional(),
    remoteName: z.string().optional(),
    current: z.boolean(),
    isDefault: z.boolean(),
    worktreePath: z.string().nullable(),
  })),
  isRepo: z.boolean(),
  hasPrimaryRemote: z.boolean(),
  nextCursor: z.number().nullable(),
  totalCount: z.number(),
});

const recordName = (id: string): string => `project-${slugify(id, 128)}`;

function storeProject(
  ctx: BehaviorContext,
  project: z.output<typeof Project>,
): Promise<DataHandle> {
  return ctx.writeResource("project", recordName(project.id), {
    ...project,
    observedAt: now(),
  });
}

function storeProjects(
  ctx: BehaviorContext,
  page: z.output<typeof ListResult>,
): Promise<DataHandle> {
  return ctx.writeResource("projects", "projects", {
    ...page,
    observedAt: now(),
  });
}

async function storeDeletion(
  ctx: BehaviorContext,
  { id, title }: z.output<typeof Project>,
): Promise<DataHandle> {
  await ctx.deleteResource?.(recordName(id));
  return await ctx.writeResource("deletion", `deletion-${slugify(id, 128)}`, {
    id,
    title,
    deletedAt: now(),
  });
}

function storeClone(
  ctx: BehaviorContext,
  clone: z.output<typeof CloneResult>,
): Promise<DataHandle> {
  return ctx.writeResource("clone", `clone-${slugify(clone.cwd, 128)}`, {
    ...clone,
    clonedAt: now(),
  });
}

function storeRefs(
  ctx: BehaviorContext,
  result: z.output<typeof RefsResult>,
  { threadId }: Args,
): Promise<DataHandle> {
  const name = `worktrees-${slugify(String(threadId), 128)}`;
  return ctx.writeResource("worktrees", name, {
    threadId,
    ...result,
    observedAt: now(),
  });
}

/** Registers, clones, and configures projects. */
export const behavior = {
  type: "@josh/t3code/project",
  version: "2026.12.15.1",
  reports: ["@josh/t3code-summary"],
  globalArguments: z.object({
    transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
      "auto uses MCP when url is set and the local t3 command otherwise.",
    ),
    url: z.url({ protocol: /^https?$/ }).optional().describe(
      "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .optional().describe("MCP bearer token; use a vault reference."),
    environmentId: z.string().min(1).optional().describe(
      "Linked environment to act in. MCP only.",
    ),
    modeLimit: z.string().regex(
      /^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/,
    ).optional().describe(
      "Narrow this client's permissions, such as auto/default. MCP only.",
    ),
    t3Bin: z.string().min(1).optional().describe("Path to the t3 command."),
    baseDir: z.string().min(1).optional().describe(
      "T3 Code data directory for the local t3 command.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request or command, not for a whole wait."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216),
  }),
  resources: {
    project: {
      description: "One project; the t3 command reports only its id and title",
      schema: z.object({
        id: z.string(),
        title: z.string(),
        workspaceRoot: z.string().nullable(),
        repositoryIdentity: z.object({
          canonicalKey: z.string(),
          displayName: z.string().optional(),
          provider: z.string().optional(),
          webUrl: z.string().optional(),
        }).nullish(),
        defaultModelSelection: z.record(z.string(), z.unknown()).nullish(),
        defaultThreadEnvMode: z.string().nullish(),
        autoPull: z.boolean().optional(),
        faviconPath: z.string().nullish(),
        projectIcon: z.record(z.string(), z.unknown()).nullish(),
        scripts: z.array(z.record(z.string(), z.unknown())).optional(),
        trackedFolders: z.array(z.object({
          path: z.string(),
          name: z.string(),
          discovered: z.boolean().optional(),
        })).optional(),
        pinnedAt: z.string().nullish(),
        archivedAt: z.string().nullish(),
        createdAt: z.string().optional(),
        updatedAt: z.string().optional(),
        commitError: z.string().optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    projects: {
      description: "One page of projects",
      schema: z.object({
        projects: z.array(z.object({
          id: z.string(),
          title: z.string(),
          workspaceRoot: z.string().nullable(),
          repositoryIdentity: z.object({
            canonicalKey: z.string(),
            displayName: z.string().optional(),
            provider: z.string().optional(),
            webUrl: z.string().optional(),
          }).nullish(),
          defaultModelSelection: z.record(z.string(), z.unknown()).nullish(),
          defaultThreadEnvMode: z.string().nullish(),
          autoPull: z.boolean().optional(),
          faviconPath: z.string().nullish(),
          projectIcon: z.record(z.string(), z.unknown()).nullish(),
          scripts: z.array(z.record(z.string(), z.unknown())).optional(),
          trackedFolders: z.array(z.object({
            path: z.string(),
            name: z.string(),
            discovered: z.boolean().optional(),
          })).optional(),
          pinnedAt: z.string().nullish(),
          archivedAt: z.string().nullish(),
          createdAt: z.string().optional(),
          updatedAt: z.string().optional(),
        })),
        nextCursor: z.number().nullable(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    deletion: {
      description: "A project removed from T3 Code; its folder stays on disk",
      schema: z.object({
        id: z.string(),
        title: z.string(),
        deletedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    clone: {
      description: "A cloned repository, not yet registered as a project",
      schema: z.object({
        cwd: z.string(),
        remoteUrl: z.string(),
        repository: z.object({
          provider: z.string(),
          nameWithOwner: z.string(),
          url: z.string(),
        }).nullable(),
        clonedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    worktrees: {
      description: "Branches and checkout paths of one thread's repository",
      schema: z.object({
        threadId: z.string(),
        refs: z.array(z.object({
          name: z.string(),
          isRemote: z.boolean().optional(),
          remoteName: z.string().optional(),
          current: z.boolean(),
          isDefault: z.boolean(),
          worktreePath: z.string().nullable(),
        })),
        isRepo: z.boolean(),
        hasPrimaryRemote: z.boolean(),
        nextCursor: z.number().nullable(),
        totalCount: z.number(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description: "Record one page of projects",
      arguments: z.object({
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).default(100),
      }),
      execute: callAndStore("t3_project_list", ListResult, storeProjects),
    },
    read: {
      description: "Record one project",
      arguments: z.object({
        projectId: z.string().min(1),
      }),
      execute: callAndStore("t3_project_read", Project, storeProject),
    },
    create: {
      description:
        "Register a folder, or make a new Git repository from the title",
      arguments: z.object({
        title: z.string().trim().min(1),
        workspaceRoot: z.string().trim().min(1).optional().describe(
          "Folder to register. Without it, T3 Code makes a repository; MCP only.",
        ),
        createWorkspaceRootIfMissing: z.boolean().optional(),
        defaultModelSelection: z.object({
          instanceId: z.string().min(1),
          model: z.string().min(1),
          options: z.record(z.string(), z.union([z.string(), z.boolean()]))
            .optional(),
        }).nullable().optional(),
        scripts: z.array(z.object({
          id: z.string().trim().min(1),
          name: z.string().trim().min(1),
          command: z.string().trim().min(1),
          icon: z.enum(["play", "test", "lint", "configure", "build", "debug"]),
          runOnWorktreeCreate: z.boolean(),
          runOnSettle: z.boolean().optional(),
          stopOnSettle: z.boolean().optional(),
          async: z.boolean().optional(),
          previewUrl: z.string().trim().min(1).optional(),
          autoOpenPreview: z.boolean().optional(),
        })).optional(),
        trackedFolders: z.array(z.object({
          path: z.string().min(1),
          name: z.string().trim().min(1).max(128),
        })).max(128).optional(),
      }),
      execute: callAndStore("t3_project_create", Project, storeProject),
    },
    update: {
      description: "Change a project; omitted settings stay as they are",
      arguments: z.object({
        projectId: z.string().min(1),
        title: z.string().trim().min(1).optional(),
        workspaceRoot: z.string().trim().min(1).optional(),
        defaultModelSelection: z.object({
          instanceId: z.string().min(1),
          model: z.string().min(1),
          options: z.record(z.string(), z.union([z.string(), z.boolean()]))
            .optional(),
        }).nullable().optional(),
        defaultThreadEnvMode: z.enum(["local", "worktree"]).nullable()
          .optional(),
        autoPull: z.boolean().optional(),
        projectIcon: z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("lucide"),
            name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
            color: z.string().min(1),
          }),
          z.object({
            kind: z.literal("emoji"),
            emoji: z.string().trim().min(1).max(32),
          }),
          z.object({
            kind: z.literal("monogram"),
            text: z.string().trim().min(1).max(32),
            color: z.string().min(1),
          }),
        ]).nullable().optional(),
        faviconPath: z.string().min(1).nullable().optional(),
        scripts: z.array(z.object({
          id: z.string().trim().min(1),
          name: z.string().trim().min(1),
          command: z.string().trim().min(1),
          icon: z.enum(["play", "test", "lint", "configure", "build", "debug"]),
          runOnWorktreeCreate: z.boolean(),
          runOnSettle: z.boolean().optional(),
          stopOnSettle: z.boolean().optional(),
          async: z.boolean().optional(),
          previewUrl: z.string().trim().min(1).optional(),
          autoOpenPreview: z.boolean().optional(),
        })).optional().describe("Replaces every script."),
        trackedFolders: z.array(z.object({
          path: z.string().min(1),
          name: z.string().trim().min(1).max(128),
        })).max(128).optional().describe("Replaces every added folder."),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional().describe(
          "Archiving keeps threads and files.",
        ),
      }),
      execute: callAndStore("t3_project_update", Project, storeProject),
    },
    delete: {
      description: "Remove a project; its folder stays on disk",
      arguments: z.object({
        projectId: z.string().min(1),
        force: z.boolean().optional().describe(
          "Also delete the project's threads.",
        ),
      }),
      execute: callAndStore("t3_project_delete", Project, storeDeletion),
    },
    clone: {
      description: "Clone a repository into a new or empty folder",
      arguments: z.object({
        destinationPath: z.string().trim().min(1),
        remoteUrl: z.string().trim().min(1).meta({ sensitive: true })
          .optional().describe(
            "Clone URL, instead of provider and repository.",
          ),
        provider: z.string().regex(/^[a-z][a-z0-9-]*$/).max(64).optional(),
        repository: z.string().trim().min(1).optional().describe(
          "Repository on the provider, such as owner/name.",
        ),
        protocol: z.enum(["auto", "ssh", "https"]).optional(),
      }),
      execute: callAndStore("t3_project_clone", CloneResult, storeClone),
    },
    listWorktrees: {
      description: "List branches and worktrees of a thread's repository",
      arguments: z.object({
        threadId: z.string().min(1),
        query: z.string().trim().min(1).max(4_096).optional(),
        refKind: z.enum(["all", "local", "remote"]).optional(),
        includeMatchingRemoteRefs: z.boolean().optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      execute: callAndStore("t3_worktree_list", RefsResult, storeRefs),
    },
  },
};
