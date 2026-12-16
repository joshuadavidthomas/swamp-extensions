// SPDX-License-Identifier: MIT
/**
 * Runs agents in T3 Code threads and records what they return. Each run is
 * stored under its own name, so one instance can dispatch many.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  assertRun,
  type BehaviorContext,
  type DataHandle,
  followRun,
  type MethodResult,
  now,
  type RunPolicy,
  withClient,
} from "./_lib/behavior.ts";
import type { T3Client } from "./_lib/client.ts";
import { T3CodeError } from "./_lib/errors.ts";
import {
  type LaunchArgs,
  launchArgs,
  type SendArgs,
  sendArgs,
} from "./_lib/launch.ts";
import { buildReviewSchema, slugify } from "./_lib/prompts.ts";
import {
  JsonObject,
  ModelSelectionSchema,
  PromptVariableSchema,
  ReviewSchema,
  type RunOutcome,
  RunRecordSchema,
  RUNTIME_MODES,
  ThreadListResult,
  WorkspaceStrategySchema,
} from "./_lib/schemas.ts";

type RunArgs = LaunchArgs & RunPolicy & { name?: string };
type ReviewArgs = LaunchArgs & Omit<RunPolicy, "wait"> & {
  name?: string;
  failOnReject: boolean;
};
type MessageArgs = SendArgs & RunPolicy & { name?: string; threadId: string };
interface CapabilitiesArgs {
  search?: string;
  refresh?: boolean;
}
interface ListThreadsArgs {
  projectId?: string;
  allProjects?: boolean;
  statuses?: (
    | "idle"
    | "preparing"
    | "queued"
    | "starting"
    | "running"
    | "waiting"
    | "completed"
    | "interrupted"
    | "failed"
    | "cancelled"
    | "rolled_back"
  )[];
  titleContains?: string;
  settled?: boolean;
  snoozed?: boolean;
  includeSubagents?: boolean;
  cursor?: number;
  limit?: number;
}

const REVIEW_INSTRUCTIONS =
  "Review only. Do not change files. Return a verdict of fail when any finding must be fixed first.";

const SearchResult = z.object({
  currentThreadId: z.string().nullish(),
  matches: z.array(z.object({
    threadId: z.string(),
    projectId: z.string(),
    title: z.string(),
    link: z.string().optional(),
    source: z.enum(["title", "user", "assistant"]),
    snippet: z.string().optional(),
    messageCreatedAt: z.string().nullish(),
  })),
});

const CapabilitiesResult = z.object({
  runtimeMode: z.string(),
  interactionMode: z.string(),
  providers: z.array(JsonObject),
  features: JsonObject,
});

function runRecord(name: string, client: T3Client, run: RunOutcome) {
  return {
    ...run,
    output: run.output ?? null,
    name,
    transport: client.transport,
    updatedAt: now(),
  };
}

function saveRun(ctx: BehaviorContext, client: T3Client, name: string) {
  return (run: RunOutcome): Promise<DataHandle> =>
    ctx.writeResource(
      "run",
      `run-${slugify(name)}`,
      runRecord(name, client, run),
    );
}

type Review = z.output<typeof ReviewSchema>;
/** A review's fields; a custom schema can leave the verdict and summary out. */
type ReviewFields =
  & Pick<Review, "findings">
  & {
    [K in "verdict" | "summary"]: Review[K] | null;
  };

function reviewFields(run: RunOutcome, custom: boolean): ReviewFields {
  const review = ReviewSchema.safeParse(run.output);
  if (review.success) return review.data;
  if (custom) return { verdict: null, summary: null, findings: [] };
  throw new T3CodeError(
    "The review finished without the requested verdict and findings.",
  );
}

function assertVerdict(verdict: ReviewFields["verdict"], link: string): void {
  if (verdict === "pass") return;
  throw new T3CodeError(
    verdict === "fail"
      ? `The review in ${link} rejected the work.`
      : `The review in ${link} returned no verdict. failOnReject needs the default review fields.`,
  );
}

function run(args: RunArgs, ctx: BehaviorContext): Promise<MethodResult> {
  return withClient(ctx, "agent run", async (client) => {
    const launch = await launchArgs(args, ctx);
    const save = saveRun(ctx, client, args.name ?? launch.title);
    const { run, handle } = await followRun(
      client,
      "t3_thread_launch",
      launch,
      args,
      save,
    );
    assertRun(run, args);
    return handle;
  });
}

function review(args: ReviewArgs, ctx: BehaviorContext): Promise<MethodResult> {
  return withClient(ctx, "agent review", async (client) => {
    const policy = { ...args, wait: true };
    const launch = await launchArgs({
      ...args,
      outputSchema: args.outputSchema ?? buildReviewSchema(),
      extraNotes: [args.extraNotes, REVIEW_INSTRUCTIONS].filter(Boolean)
        .join("\n\n"),
    }, ctx);
    const name = args.name ?? launch.title;
    const { run, handle } = await followRun(
      client,
      "t3_thread_launch",
      launch,
      policy,
      saveRun(ctx, client, name),
    );
    assertRun(run, policy);
    if (run.waitingForAnswer) return handle;
    const fields = reviewFields(run, args.outputSchema !== undefined);
    const stored = await ctx.writeResource(
      "review",
      `review-${slugify(name)}`,
      {
        ...runRecord(name, client, run),
        ...fields,
      },
    );
    if (args.failOnReject) {
      assertVerdict(fields.verdict, run.link ?? run.threadId);
    }
    return stored;
  });
}

function send(args: MessageArgs, ctx: BehaviorContext): Promise<MethodResult> {
  return withClient(ctx, "message", async (client) => {
    const { run, handle } = await followRun(
      client,
      "t3_thread_send",
      await sendArgs(args.threadId, args, ctx),
      args,
      saveRun(ctx, client, args.name ?? args.threadId),
    );
    assertRun(run, args);
    return handle;
  });
}

function capabilities(
  args: CapabilitiesArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  return withClient(ctx, "capabilities", async (client) => {
    const found = await client.call(
      "orchestrator_capabilities",
      args,
      CapabilitiesResult,
    );
    return await ctx.writeResource("capabilities", "capabilities", {
      ...found,
      updatedAt: now(),
    });
  });
}

function list(
  args: ListThreadsArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread list", async (client) => {
    const { threads, nextCursor, total } = await client.call(
      "t3_thread_list",
      args,
      ThreadListResult,
    );
    return await ctx.writeResource("threads", "threads", {
      threads,
      nextCursor,
      total,
      truncated: nextCursor !== null,
      updatedAt: now(),
    });
  });
}

function search(
  args: { query: string; limit: number },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  return withClient(ctx, "thread search", async (client) => {
    const { matches } = await client.call(
      "t3_thread_search",
      args,
      SearchResult,
    );
    return await ctx.writeResource("matches", "matches", {
      query: args.query,
      matches,
      truncated: matches.length >= args.limit,
      updatedAt: now(),
    });
  });
}

/** Dispatches agent runs, reviews, and messages across T3 Code threads. */
export const behavior = {
  type: "@josh/t3code/runner",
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
    run: {
      description: "Latest state of one named run",
      schema: z.object({ name: z.string(), ...RunRecordSchema.shape }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    review: {
      description: "Finished review with its verdict and findings",
      schema: z.object({
        name: z.string(),
        ...RunRecordSchema.shape,
        // Null when a custom review schema leaves these fields out.
        verdict: ReviewSchema.shape.verdict.nullable(),
        summary: ReviewSchema.shape.summary.nullable(),
        findings: ReviewSchema.shape.findings,
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    capabilities: {
      description: "Providers, models, and modes available to new threads",
      schema: CapabilitiesResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "1d",
      garbageCollection: 10,
    },
    threads: {
      description: "One page of threads, newest first",
      schema: ThreadListResult.omit({ currentThreadId: true }).extend({
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    matches: {
      description: "Threads matching the latest search",
      schema: z.object({
        query: z.string(),
        matches: SearchResult.shape.matches,
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description: "Start an agent in a new thread and record its result",
      kind: "action",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Name the stored result. Defaults to the thread title.",
        ),
        prompt: z.string().optional().describe("Message template."),
        promptFile: z.string().min(1).optional().describe(
          "Template file, relative to the Swamp repository. Use instead of prompt.",
        ),
        variables: z.record(
          z.string(),
          PromptVariableSchema,
        ).optional().describe("Values for {{name}} placeholders."),
        files: z.array(z.string().min(1)).optional().describe(
          "Text files to include in the message.",
        ),
        extraNotes: z.string().optional(),
        projectId: z.string().min(1).optional().describe(
          "Project id. The local t3 command also accepts a folder.",
        ),
        scratch: z.boolean().optional().describe(
          "Start in a new scratch folder instead of a project.",
        ),
        title: z.string().min(1).max(512).optional().describe(
          "Thread title. Defaults to the first line of the message.",
        ),
        generateTitle: z.boolean().optional(),
        modelSelection: z.strictObject(ModelSelectionSchema.shape).optional(),
        runtimeMode: z.enum(RUNTIME_MODES).optional(),
        interactionMode: z.enum(["default", "plan"]).optional(),
        workspaceStrategy: z.discriminatedUnion(
          "type",
          WorkspaceStrategySchema.options,
        ).optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema for data the agent must return.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
        wait: z.boolean().default(true),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
      }),
      execute: run,
    },
    review: {
      description: "Run a reviewing agent and record its verdict and findings",
      kind: "action",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Name the stored result. Defaults to the thread title.",
        ),
        prompt: z.string().optional().describe("Message template."),
        promptFile: z.string().min(1).optional().describe(
          "Template file, relative to the Swamp repository. Use instead of prompt.",
        ),
        variables: z.record(
          z.string(),
          PromptVariableSchema,
        ).optional().describe("Values for {{name}} placeholders."),
        files: z.array(z.string().min(1)).optional().describe(
          "Text files to include in the message.",
        ),
        extraNotes: z.string().optional(),
        projectId: z.string().min(1).optional().describe(
          "Project id. The local t3 command also accepts a folder.",
        ),
        scratch: z.boolean().optional().describe(
          "Start in a new scratch folder instead of a project.",
        ),
        title: z.string().min(1).max(512).optional().describe(
          "Thread title. Defaults to the first line of the message.",
        ),
        generateTitle: z.boolean().optional(),
        modelSelection: z.strictObject(ModelSelectionSchema.shape).optional(),
        runtimeMode: z.enum(RUNTIME_MODES).optional(),
        interactionMode: z.enum(["default", "plan"]).optional(),
        workspaceStrategy: z.discriminatedUnion(
          "type",
          WorkspaceStrategySchema.options,
        ).optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "Replaces the default review schema.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
        failOnReject: z.boolean().default(false).describe(
          "Fail when the verdict is not pass.",
        ),
      }),
      execute: review,
    },
    send: {
      description: "Send a message to any thread and record its result",
      kind: "action",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Name the stored result. Defaults to the thread id.",
        ),
        threadId: z.string().min(1),
        prompt: z.string().optional().describe("Message template."),
        promptFile: z.string().min(1).optional().describe(
          "Template file, relative to the Swamp repository. Use instead of prompt.",
        ),
        variables: z.record(
          z.string(),
          PromptVariableSchema,
        ).optional().describe("Values for {{name}} placeholders."),
        files: z.array(z.string().min(1)).optional().describe(
          "Text files to include in the message.",
        ),
        extraNotes: z.string().optional(),
        mode: z.enum(["auto", "queue", "steer", "restart"]).optional(),
        freshContext: z.boolean().optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema for data the agent must return.",
        ),
        clientRequestId: z.string().min(1).max(256).optional().describe(
          "Reuse it to retry the same call without starting a second run.",
        ),
        wait: z.boolean().default(true),
        waitTimeoutMs: z.number().int().min(1).default(1_800_000),
        failOnQuestion: z.boolean().default(false).describe(
          "Fail when the run needs an answer instead of recording it.",
        ),
      }),
      execute: send,
    },
    capabilities: {
      description: "List providers, models, and modes",
      kind: "read",
      arguments: z.object({
        search: z.string().min(1).max(200).optional(),
        refresh: z.boolean().optional(),
      }),
      execute: capabilities,
    },
    list: {
      description: "List threads, one page at a time",
      kind: "list",
      arguments: z.object({
        projectId: z.string().min(1).optional(),
        allProjects: z.boolean().optional(),
        statuses: z.array(z.enum([
          "idle",
          "preparing",
          "queued",
          "starting",
          "running",
          "waiting",
          "completed",
          "interrupted",
          "failed",
          "cancelled",
          "rolled_back",
        ])).max(10).optional(),
        titleContains: z.string().min(1).max(256).optional(),
        settled: z.boolean().optional(),
        snoozed: z.boolean().optional(),
        includeSubagents: z.boolean().optional(),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: list,
    },
    search: {
      description: "Search active threads by title and message text",
      kind: "list",
      arguments: z.object({
        query: z.string().trim().min(2),
        projectId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      execute: search,
    },
  },
};
rejectUnknownArguments(behavior);
