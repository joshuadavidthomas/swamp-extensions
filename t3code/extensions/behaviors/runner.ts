// SPDX-License-Identifier: MIT
/**
 * Runs agents in T3 Code threads and records what they return. Each run is
 * stored under its own name, so one instance can dispatch many.
 *
 * @module
 */
import { z } from "npm:zod@4";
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
  ReviewSchema,
  type RunOutcome,
  ThreadListResult,
} from "./_lib/schemas.ts";

type Args = Record<string, unknown>;
type RunArgs = LaunchArgs & RunPolicy & { name?: string };
type ReviewArgs = LaunchArgs & Omit<RunPolicy, "wait"> & {
  name?: string;
  failOnReject: boolean;
};
type MessageArgs = SendArgs & RunPolicy & { name?: string; threadId: string };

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

function runRecord(name: string, client: T3Client, run: RunOutcome): Args {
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

function reviewFields(output: unknown, custom: boolean): Args {
  const review = ReviewSchema.safeParse(output);
  if (review.success) return review.data;
  if (custom) return { verdict: null, summary: null, findings: [] };
  throw new T3CodeError(
    "The review finished without the requested verdict and findings.",
  );
}

function assertVerdict(verdict: unknown, link: string): void {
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
    const fields = reviewFields(run.output, args.outputSchema !== undefined);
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

function capabilities(args: Args, ctx: BehaviorContext): Promise<MethodResult> {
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

function list(args: Args, ctx: BehaviorContext): Promise<MethodResult> {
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

function search(args: Args, ctx: BehaviorContext): Promise<MethodResult> {
  return withClient(ctx, "thread search", async (client) => {
    const { matches } = await client.call(
      "t3_thread_search",
      args,
      SearchResult,
    );
    return await ctx.writeResource("matches", "matches", {
      query: args.query,
      matches,
      truncated: matches.length >= Number(args.limit),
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
      schema: z.object({
        name: z.string(),
        threadId: z.string(),
        runId: z.string().nullable(),
        link: z.string().nullable(),
        status: z.string(),
        waitingForAnswer: z.boolean(),
        timedOut: z.boolean(),
        pendingRequestIds: z.array(z.string()),
        reply: z.string().nullable(),
        error: z.string().nullable(),
        output: z.unknown(),
        transport: z.enum(["mcp", "cli"]),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    review: {
      description: "Finished review with its verdict and findings",
      schema: z.object({
        name: z.string(),
        threadId: z.string(),
        runId: z.string().nullable(),
        link: z.string().nullable(),
        status: z.string(),
        waitingForAnswer: z.boolean(),
        timedOut: z.boolean(),
        pendingRequestIds: z.array(z.string()),
        reply: z.string().nullable(),
        error: z.string().nullable(),
        output: z.unknown(),
        transport: z.enum(["mcp", "cli"]),
        updatedAt: z.iso.datetime(),
        verdict: z.enum(["pass", "fail"]).nullable(),
        summary: z.string().nullable(),
        findings: z.array(z.object({
          severity: z.enum(["critical", "high", "medium", "low", "info"]),
          area: z.string(),
          issue: z.string(),
          suggestion: z.string(),
        })),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    capabilities: {
      description: "Providers, models, and modes available to new threads",
      schema: z.object({
        runtimeMode: z.string(),
        interactionMode: z.string(),
        providers: z.array(z.record(z.string(), z.unknown())),
        features: z.record(z.string(), z.unknown()),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    threads: {
      description: "One page of threads, newest first",
      schema: z.object({
        threads: z.array(z.object({
          threadId: z.string(),
          projectId: z.string(),
          title: z.string(),
          link: z.string().optional(),
          status: z.string(),
          latestRunId: z.string().nullable(),
          providerInstanceId: z.string(),
          model: z.string(),
          settled: z.boolean(),
          waitingForInput: z.boolean().optional(),
          updatedAt: z.string(),
        })),
        nextCursor: z.number().nullable(),
        total: z.number(),
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    matches: {
      description: "Threads matching the latest search",
      schema: z.object({
        query: z.string(),
        matches: z.array(z.object({
          threadId: z.string(),
          projectId: z.string(),
          title: z.string(),
          link: z.string().optional(),
          source: z.enum(["title", "user", "assistant"]),
          snippet: z.string().optional(),
          messageCreatedAt: z.string().nullish(),
        })),
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description: "Start an agent in a new thread and record its result",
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
          z.union([z.string(), z.number(), z.boolean()]),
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
        modelSelection: z.object({
          instanceId: z.string().min(1),
          model: z.string().min(1),
          options: z.record(z.string(), z.union([z.string(), z.boolean()]))
            .optional(),
        }).optional(),
        runtimeMode: z.enum([
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ]).optional(),
        interactionMode: z.enum(["default", "plan"]).optional(),
        workspaceStrategy: z.discriminatedUnion("type", [
          z.object({
            type: z.literal("root"),
            branch: z.string().min(1).optional(),
          }),
          z.object({
            type: z.literal("existing_worktree"),
            worktreePath: z.string().min(1),
            branch: z.string().min(1).optional(),
          }),
          z.object({
            type: z.literal("worktree"),
            baseRef: z.string().min(1).optional(),
            branch: z.string().min(1).optional(),
            startFromOrigin: z.boolean().optional(),
            repositories: z.array(z.object({ path: z.string().min(1) }))
              .optional(),
          }),
        ]).optional(),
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
          z.union([z.string(), z.number(), z.boolean()]),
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
        modelSelection: z.object({
          instanceId: z.string().min(1),
          model: z.string().min(1),
          options: z.record(z.string(), z.union([z.string(), z.boolean()]))
            .optional(),
        }).optional(),
        runtimeMode: z.enum([
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ]).optional(),
        interactionMode: z.enum(["default", "plan"]).optional(),
        workspaceStrategy: z.discriminatedUnion("type", [
          z.object({
            type: z.literal("root"),
            branch: z.string().min(1).optional(),
          }),
          z.object({
            type: z.literal("existing_worktree"),
            worktreePath: z.string().min(1),
            branch: z.string().min(1).optional(),
          }),
          z.object({
            type: z.literal("worktree"),
            baseRef: z.string().min(1).optional(),
            branch: z.string().min(1).optional(),
            startFromOrigin: z.boolean().optional(),
            repositories: z.array(z.object({ path: z.string().min(1) }))
              .optional(),
          }),
        ]).optional(),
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
          z.union([z.string(), z.number(), z.boolean()]),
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
      arguments: z.object({
        search: z.string().min(1).max(200).optional(),
        refresh: z.boolean().optional(),
      }),
      execute: capabilities,
    },
    list: {
      description: "List threads, one page at a time",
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
      arguments: z.object({
        query: z.string().trim().min(2),
        projectId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      execute: search,
    },
  },
};
