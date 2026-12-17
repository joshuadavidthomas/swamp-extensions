// SPDX-License-Identifier: MIT
/**
 * Method arguments that several behaviors take, each written once.
 *
 * Swamp's registry only finds arguments written in a behavior's own file, so
 * scripts/write_out_arguments.ts puts these back there before publishing.
 * @module
 */
import { z } from "npm:zod@4";
import {
  ModelSelectionSchema,
  PromptVariableSchema,
  RUNTIME_MODES,
  WorkspaceStrategySchema,
} from "./schemas.ts";

/** A thread any method may act on. */
export const ThreadId = z.string().min(1).describe(
  "Thread id, from runner or thread.",
);

/** Where the next page starts. */
export const Cursor = z.number().int().min(0).optional().describe(
  "nextCursor from the previous page.",
);

/** The size of a page. */
export const Limit = z.number().int().min(1).max(100).optional().describe(
  "Most results in one page.",
);

/** How long to wait for a run, and what to do when it asks something. */
export const waitFields = {
  waitTimeoutMs: z.number().int().min(1).default(1_800_000).describe(
    "Limit for the whole wait. The method then fails, but the agent keeps working.",
  ),
  failOnQuestion: z.boolean().default(false).describe(
    "Fail when the run needs an answer instead of recording it.",
  ),
};

/** The message an agent gets. */
const messageFields = {
  prompt: z.string().optional().describe(
    "Message for the agent. May hold {{name}} placeholders.",
  ),
  promptFile: z.string().min(1).optional().describe(
    "Template file, relative to the Swamp repository. Use instead of prompt.",
  ),
  variables: z.record(z.string(), PromptVariableSchema).optional().describe(
    "Values for {{name}} placeholders.",
  ),
  files: z.array(z.string().min(1)).optional().describe(
    "Text files to include in the message.",
  ),
  extraNotes: z.string().optional().describe(
    "Text to add after the message and files, under a Notes heading.",
  ),
};

/** What a run returns, and whether to wait for it. */
const runFields = {
  outputSchema: z.record(z.string(), z.unknown()).optional().describe(
    "JSON Schema for data the agent must return.",
  ),
  clientRequestId: z.string().min(1).max(256).optional().describe(
    "Reuse it to retry the same call without starting a second run. MCP only.",
  ),
  wait: z.boolean().default(true).describe(
    "Set false to return once the run has started.",
  ),
  ...waitFields,
};

/** Everything needed to start an agent in a new thread. */
export const launchFields = {
  ...messageFields,
  projectId: z.string().min(1).optional().describe(
    "Project id. The local t3 command also accepts a project's folder.",
  ),
  scratch: z.boolean().optional().describe(
    "Start in a new scratch folder instead of a project. MCP only.",
  ),
  title: z.string().min(1).max(512).optional().describe(
    "Thread title. Defaults to the first line of the message.",
  ),
  generateTitle: z.boolean().optional().describe(
    "Let T3 Code write the title from the message.",
  ),
  modelSelection: ModelSelectionSchema.optional().describe(
    "Provider instance, model, and options, from runner capabilities. Defaults to the project's model.",
  ),
  runtimeMode: z.enum(RUNTIME_MODES).optional().describe(
    "What the agent may do without a person's approval, from approval-required to full-access. MCP only.",
  ),
  interactionMode: z.enum(["default", "plan"]).optional().describe(
    "plan has the agent propose changes instead of making them. MCP only.",
  ),
  workspaceStrategy: WorkspaceStrategySchema.optional().describe(
    "Where the agent works. root, the default, is the project folder. worktree is a new checkout of baseRef, without uncommitted changes.",
  ),
  ...runFields,
};

/** Everything needed to send a message to an existing thread. */
export const sendFields = {
  ...messageFields,
  mode: z.enum(["auto", "queue", "steer", "restart"]).optional().describe(
    "auto starts an idle thread and steers or queues in a busy one; queue waits for the turn to end; steer adds to it; restart interrupts it. t3 only queues.",
  ),
  freshContext: z.boolean().optional().describe(
    "Start a new agent session that does not know the earlier messages. MCP only.",
  ),
  ...runFields,
};
