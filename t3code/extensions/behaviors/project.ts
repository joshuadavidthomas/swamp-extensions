// SPDX-License-Identifier: MIT
/**
 * Registers, clones, and configures T3 Code projects, and lists their
 * worktrees.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  callAndStore,
  type DataHandle,
  now,
} from "./_lib/behavior.ts";
import { withoutUserInfo } from "./_lib/redact.ts";
import { slugify } from "./_lib/prompts.ts";
import { JsonObject, ModelSelectionSchema } from "./_lib/schemas.ts";

// The locator is left out: its remote URL may carry a credential.
const Repository = z.object({
  canonicalKey: z.string(),
  displayName: z.string().optional(),
  provider: z.string().optional(),
  webUrl: z.string().optional(),
});
const StoredProject = z.object({
  id: z.string(),
  title: z.string(),
  workspaceRoot: z.string().nullable(),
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
const SafeUrl = z.string().transform(withoutUserInfo);
// The local command reports only the id, title, and sometimes the folder.
const Project = StoredProject.extend({
  workspaceRoot: z.string().nullable().default(null),
  repositoryIdentity: Repository.extend({ webUrl: SafeUrl.optional() })
    .nullish(),
});
const ListResult = z.object({
  projects: z.array(Project),
  nextCursor: z.number().nullable(),
});
const ClonedRepository = z.object({
  provider: z.string(),
  nameWithOwner: z.string(),
  url: z.string(),
});
const StoredClone = z.object({
  cwd: z.string(),
  remoteUrl: z.string(),
  repository: ClonedRepository.nullable(),
});
const CloneResult = StoredClone.extend({
  remoteUrl: SafeUrl,
  repository: ClonedRepository.extend({ url: SafeUrl }).nullable(),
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

/** A command the project offers in its threads. */
const ProjectScript = z.strictObject({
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
});
/** Another folder the project's threads can use. */
const TrackedFolder = z.strictObject({
  path: z.string().min(1),
  name: z.string().trim().min(1).max(128),
});

const recordName = (id: string): string => `project-${slugify(id, 128)}`;

function storeProject(
  ctx: BehaviorContext,
  project: z.output<typeof Project>,
): Promise<DataHandle> {
  return ctx.writeResource("project", recordName(project.id), {
    ...project,
    sourceUpdatedAt: project.updatedAt,
    updatedAt: now(),
  });
}

function storeProjects(
  ctx: BehaviorContext,
  page: z.output<typeof ListResult>,
): Promise<DataHandle> {
  return ctx.writeResource("projects", "projects", {
    ...page,
    truncated: page.nextCursor !== null,
    updatedAt: now(),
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
  { threadId }: { threadId: string },
): Promise<DataHandle> {
  const name = `worktrees-${slugify(threadId, 128)}`;
  return ctx.writeResource("worktrees", name, {
    threadId,
    ...result,
    truncated: result.nextCursor !== null,
    updatedAt: now(),
  });
}

/** Registers, clones, and configures projects. */
export const behavior = {
  type: "@josh/t3code/project",
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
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
      .default(16_777_216).describe("Largest response to accept, in bytes."),
  }),
  resources: {
    project: {
      description: "One project; the t3 command reports only its id and title",
      schema: StoredProject.extend({
        sourceUpdatedAt: z.string().optional().describe(
          "When T3 Code last changed the project.",
        ),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    projects: {
      description: "One page of projects",
      schema: z.object({
        projects: z.array(StoredProject.omit({ commitError: true })),
        nextCursor: ListResult.shape.nextCursor,
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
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
      schema: StoredClone.extend({ clonedAt: z.iso.datetime() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    worktrees: {
      description: "Branches and checkout paths of one thread's repository",
      schema: z.object({
        threadId: z.string(),
        ...RefsResult.shape,
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description: "Record one page of projects. MCP only",
      kind: "list",
      arguments: z.object({
        cursor: z.number().int().min(0).optional().describe(
          "nextCursor from the previous page.",
        ),
        limit: z.number().int().min(1).max(100).default(100).describe(
          "Most results in one page.",
        ),
      }),
      execute: callAndStore("t3_project_list", ListResult, storeProjects),
    },
    read: {
      description:
        "Record one project's folder, settings, and scripts. MCP only",
      kind: "read",
      arguments: z.object({
        projectId: z.string().min(1).describe("Project id, from project list."),
      }),
      execute: callAndStore("t3_project_read", Project, storeProject),
    },
    create: {
      description:
        "Register a folder as a project, or make a new Git repository from the title",
      kind: "create",
      arguments: z.object({
        title: z.string().trim().min(1).describe("Project name."),
        workspaceRoot: z.string().trim().min(1).optional().describe(
          "Folder to register. The local t3 command needs it. Over MCP, T3 Code makes a repository without it.",
        ),
        createWorkspaceRootIfMissing: z.boolean().optional().describe(
          "Create workspaceRoot when it does not exist. MCP only.",
        ),
        defaultModelSelection: z.strictObject(ModelSelectionSchema.shape)
          .nullable()
          .optional().describe(
            "Model for new threads, from runner capabilities. MCP only.",
          ),
        scripts: z.array(ProjectScript).optional().describe(
          "Saved commands, such as a setup script for new worktrees. MCP only.",
        ),
        trackedFolders: z.array(TrackedFolder).max(128).optional().describe(
          "Other folders the project uses, by absolute path. MCP only.",
        ),
      }),
      execute: callAndStore("t3_project_create", Project, storeProject),
    },
    update: {
      description: "Change a project; omitted settings stay as they are",
      kind: "update",
      arguments: z.object({
        projectId: z.string().min(1).describe("Project id, from project list."),
        title: z.string().trim().min(1).optional().describe("Project name."),
        workspaceRoot: z.string().trim().min(1).optional().describe(
          "New location of the project folder. Moves no files. MCP only.",
        ),
        defaultModelSelection: z.strictObject(ModelSelectionSchema.shape)
          .nullable()
          .optional().describe(
            "Model for new threads, from runner capabilities. null clears it. MCP only.",
          ),
        defaultThreadEnvMode: z.enum(["local", "worktree"]).nullable()
          .optional().describe(
            "Where new threads work: local is the project folder, worktree a new checkout. null uses the environment's preference. MCP only.",
          ),
        autoPull: z.boolean().optional().describe(
          "Keep the project's checkout up to date in the background. MCP only.",
        ),
        projectIcon: z.discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("lucide"),
            name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
            color: z.string().min(1),
          }),
          z.strictObject({
            kind: z.literal("emoji"),
            emoji: z.string().trim().min(1).max(32),
          }),
          z.strictObject({
            kind: z.literal("monogram"),
            text: z.string().trim().min(1).max(32),
            color: z.string().min(1),
          }),
        ]).nullable().optional().describe(
          "Icon for the project. null removes it. MCP only.",
        ),
        faviconPath: z.string().min(1).nullable().optional().describe(
          "Image file in the project to use as its icon. null removes it. MCP only.",
        ),
        scripts: z.array(ProjectScript).optional().describe(
          "Replaces every script. MCP only.",
        ),
        trackedFolders: z.array(TrackedFolder).max(128).optional().describe(
          "Replaces every added folder. MCP only.",
        ),
        pinned: z.boolean().optional().describe(
          "Sort the project first. MCP only.",
        ),
        archived: z.boolean().optional().describe(
          "Archiving keeps threads and files. MCP only.",
        ),
      }),
      execute: callAndStore("t3_project_update", Project, storeProject),
    },
    delete: {
      description: "Remove a project; its folder stays on disk",
      // Not "delete": that kind makes Swamp mark every record here deleted.
      kind: "action",
      arguments: z.object({
        projectId: z.string().min(1).describe("Project id, from project list."),
        force: z.boolean().optional().describe(
          "Also delete the project's threads.",
        ),
      }),
      execute: callAndStore("t3_project_delete", Project, storeDeletion),
    },
    clone: {
      description:
        "Clone a repository into a new or empty folder. Run create afterwards to make it a project. MCP only",
      kind: "create",
      arguments: z.object({
        destinationPath: z.string().trim().min(1).describe(
          "New or empty folder on the server.",
        ),
        remoteUrl: z.string().trim().min(1).meta({ sensitive: true })
          .optional().describe(
            "Clone URL, instead of provider and repository.",
          ),
        provider: z.string().regex(/^[a-z][a-z0-9-]*$/).max(64).optional()
          .describe(
            "Where the repository is, such as github. Use with repository.",
          ),
        repository: z.string().trim().min(1).optional().describe(
          "Repository on the provider, such as owner/name.",
        ),
        protocol: z.enum(["auto", "ssh", "https"]).optional().describe(
          "How to clone from provider.",
        ),
      }),
      execute: callAndStore("t3_project_clone", CloneResult, storeClone),
    },
    listWorktrees: {
      description:
        "List branches and worktrees of a thread's repository. MCP only",
      kind: "list",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        query: z.string().trim().min(1).max(4_096).optional().describe(
          "Keep branches with this text in the name.",
        ),
        refKind: z.enum(["all", "local", "remote"]).optional().describe(
          "local branches, remote branches, or all.",
        ),
        includeMatchingRemoteRefs: z.boolean().optional().describe(
          "Also list a remote branch when a local one has the same name.",
        ),
        cursor: z.number().int().min(0).optional().describe(
          "nextCursor from the previous page.",
        ),
        limit: z.number().int().min(1).max(200).optional().describe(
          "Most results in one page.",
        ),
      }),
      execute: callAndStore("t3_worktree_list", RefsResult, storeRefs),
    },
  },
};
rejectUnknownArguments(behavior);
