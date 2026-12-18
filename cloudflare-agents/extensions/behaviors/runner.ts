// SPDX-License-Identifier: MIT
/**
 * Runs prompts on an agent app built with the Cloudflare Agents SDK. The app
 * keeps each run going on its own, so a run outlives the Swamp process that
 * started it and any later process can collect its result.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import type { MethodResult } from "./_lib/context.ts";
import { CloudflareAgentsError } from "./_lib/errors.ts";
import {
  type BehaviorContext,
  Operations,
  type StoredOperation,
} from "./_lib/operations.ts";
import { REVIEW_JSON_SCHEMA, reviewPrompt } from "./_lib/reviews.ts";
import {
  type Effort,
  isSafeUrl,
  type JsonRecord,
  type OperationRecord,
  OperationRecordSchema,
  type Provider,
  ReviewResultSchema,
  RunResultSchema,
  SessionSchema,
  TranscriptSchema,
} from "./_lib/schemas.ts";

/** A prompt as the methods take it. Their inputs are flat, so `--input` works. */
interface PromptArgs {
  name?: string;
  prompt: string;
  model?: string;
  effort?: Effort;
  outputSchema?: JsonRecord;
  session?: string;
  codeRemote?: string;
  codeToken?: string;
  codeCommit?: string;
  codeBranch?: string;
  readOnly: boolean;
}
type RunArgs = PromptArgs & { waitTimeoutMs: number };
interface WaitArgs {
  name?: string;
  session?: string;
  codeToken?: string;
  waitTimeoutMs: number;
}
interface ReviewArgs {
  name?: string;
  prompt?: string;
  promptFile?: string;
  diff?: string;
  files?: string[];
  model?: string;
  effort?: Effort;
  codeRemote?: string;
  codeToken?: string;
  codeCommit?: string;
  waitTimeoutMs: number;
}
interface SessionArgs {
  name?: string;
  session?: string;
}

/** Record a prompt and make sure the app has it. */
async function start(
  args: PromptArgs & { isReview?: boolean },
  ctx: BehaviorContext,
): Promise<StoredOperation & { operations: Operations }> {
  const { codeRemote: remote, codeCommit: commit, codeBranch: branch } = args;
  const { codeToken, readOnly } = args;
  const given = [remote, codeToken, commit]
    .filter((part) => part !== undefined).length;
  if (given % 3 !== 0 || (branch !== undefined && given === 0)) {
    throw new CloudflareAgentsError(
      "Give codeRemote, codeToken, and codeCommit together, or none of them.",
    );
  }
  if (readOnly && (branch !== undefined || given === 0)) {
    throw new CloudflareAgentsError(
      "readOnly is for a run on code, and pushes nothing: give it codeRemote, codeToken, and codeCommit, and no codeBranch.",
    );
  }
  if (args.outputSchema && ctx.globalArgs.provider === "pi") {
    throw new CloudflareAgentsError(
      "Pi cannot be held to an outputSchema. Ask for JSON in the prompt, or use provider claude or codex.",
    );
  }
  const code = remote !== undefined && commit !== undefined
    ? { remote, commit, branch, readOnly }
    : undefined;
  const { name, prompt, model, effort, outputSchema, session, isReview } = args;
  const operations = new Operations(ctx, codeToken);
  const recorded = await operations.record({
    ...{ name, prompt, model, effort, outputSchema, session, isReview },
    code,
  });
  return { operations, ...await operations.send(recorded) };
}

async function submit(
  args: PromptArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const { operation, handle } = await start(args, ctx);
  ctx.logger.info("The app has operation {name}", { name: operation.name });
  return { dataHandles: [handle] };
}

/** The recorded run that a method is about; it fails if there is none. */
async function findRun(
  { name, session }: SessionArgs,
  operations: Operations,
): Promise<OperationRecord> {
  const found = await operations.find(name, session);
  if (found) return found;
  throw new CloudflareAgentsError(
    name === undefined
      ? "This behavior has not recorded any run."
      : `There is no run named "${name}", here or in the app. If a process was killed before it sent the prompt, run it again with the same name. If the prompt was sent with a session, give the same one.`,
  );
}

async function wait(
  { waitTimeoutMs, codeToken, ...which }: WaitArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx, codeToken);
  const { operation } = await operations
    .send(await findRun(which, operations));
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
}

async function run(
  { waitTimeoutMs, ...prompt }: RunArgs & { isReview?: boolean },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const { operations, operation } = await start(prompt, ctx);
  ctx.logger.info("Waiting for operation {name}", { name: operation.name });
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
}

async function review(
  { prompt, promptFile, diff, files, ...rest }: ReviewArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  if ((prompt === undefined) === (promptFile === undefined)) {
    throw new CloudflareAgentsError(
      "Give what to look for as prompt or as promptFile.",
    );
  }
  if ((diff === undefined) === !files?.length) {
    throw new CloudflareAgentsError("Give what to review as diff or as files.");
  }
  const hasCode = rest.codeRemote !== undefined;
  if (files?.length && !hasCode) {
    throw new CloudflareAgentsError(
      "The agent does not run on this machine, so files needs codeRemote, codeToken, and codeCommit. Without code, give a diff.",
    );
  }
  const instructions = prompt ?? await Deno.readTextFile(promptFile!);
  return await run({
    ...rest,
    prompt: reviewPrompt(instructions, { diff, files }),
    // Pi cannot be held to one. It gets the same format in the prompt.
    outputSchema: ctx.globalArgs.provider === "pi"
      ? undefined
      : REVIEW_JSON_SCHEMA,
    readOnly: hasCode,
    isReview: true,
  }, ctx);
}

async function abort(
  { waitTimeoutMs, ...which }: SessionArgs & { waitTimeoutMs: number },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx);
  const operation = await findRun(which, operations);
  return { dataHandles: [await operations.abort(operation, waitTimeoutMs)] };
}

/** The session that a method is about: one named itself, or a run's. */
async function findSession(
  { name, session }: SessionArgs,
  operations: Operations,
  ctx: BehaviorContext,
): Promise<{ provider: Provider; session: string; run?: OperationRecord }> {
  if (name === undefined && session !== undefined) {
    return { provider: ctx.globalArgs.provider, session };
  }
  const run = await findRun({ name, session }, operations);
  return { provider: run.provider, session: run.session, run };
}

async function messages(
  args: SessionArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx);
  const { provider, session } = await findSession(args, operations, ctx);
  const handle = await ctx.writeResource(
    "transcript",
    `transcript-${session}`,
    {
      sessionId: session,
      provider,
      messages: await operations.messages({ provider, session }),
      updatedAt: new Date().toISOString(),
    },
  );
  return { dataHandles: [handle] };
}

async function deleteSession(
  { discardChanges, ...which }: SessionArgs & { discardChanges: boolean },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  if (which.name === undefined && which.session === undefined) {
    throw new CloudflareAgentsError(
      "Say which session to delete, with name or session.",
    );
  }
  const operations = new Operations(ctx);
  const { provider, session, run } = await findSession(which, operations, ctx);
  // Any run in the session goes with it, not only the one named.
  const open = run && !operations.hasResult(run)
    ? run
    : await operations.uncollected({ provider, session });
  if (open && !discardChanges) {
    throw new CloudflareAgentsError(
      `The result of "${open.name}" is not recorded yet, and would be lost. Call wait or abort first.`,
    );
  }
  ctx.logger.warning("Deleting session {session} for good", { session });
  await operations.deleteSession({ provider, session }, discardChanges);
  const handle = await ctx.writeResource("session", `session-${session}`, {
    sessionId: session,
    provider,
    status: "deleted",
    updatedAt: new Date().toISOString(),
  });
  return { dataHandles: [handle] };
}

/** Ids that fit in a URL path. */
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CODE_TOKEN = /^[\x21-\x7e]{8,4096}$/;
const CODE_TOKEN_RULE = "Use 8 or more printable characters without spaces.";

/** Runs prompts on one agent app and records what it answers. */
export const behavior = {
  type: "@josh/cloudflare-agents/runner",
  version: "2026.12.17.1",
  globalArguments: z.object({
    url: z.string().refine(
      isSafeUrl,
      "Use an https URL without credentials, query, or fragment. Plain http works only for this machine (localhost), because it would expose the token.",
    ).describe("Address of the deployed app, such as https://x.workers.dev."),
    token: z.string().regex(
      /^[\x21-\x7e]{16,}$/,
      "Use 16 or more printable characters without spaces.",
    ).meta({ sensitive: true }).describe(
      "The app's AGENT_TOKEN; use a vault reference.",
    ),
    provider: z.enum(["pi", "claude", "codex"]).default("pi").describe(
      "Agent that runs prompts. claude and codex need an app that is deployed with containers.",
    ),
    defaultModel: z.string().min(1).max(256).optional().describe(
      "Model for prompts that name none: a Workers AI id for pi, or the provider's own for claude and codex. Defaults to the app's.",
    ),
    timeoutMs: z.number().int().min(1_000).max(600_000).default(30_000)
      .describe("Limit for each request, not for a whole wait."),
  }),
  resources: {
    operation: {
      description: "A prompt, and how far it has come",
      schema: OperationRecordSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    runResult: {
      description: "The result of a finished prompt",
      schema: RunResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    reviewResult: {
      description: "The result of a finished review",
      schema: ReviewResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    transcript: {
      description: "The messages of a session, as last read",
      schema: TranscriptSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    session: {
      description: "A session that was deleted from the app",
      schema: SessionSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    run: {
      description: "Run a prompt, on code if given, and record its result",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Name of the run and its result. Defaults to one made from the prompt. The same name continues an unfinished run.",
        ),
        prompt: z.string().min(1).meta({ data: true }),
        model: z.string().min(1).max(256).optional().describe(
          "Model for this prompt. A session keeps the one it started with.",
        ),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional()
          .describe(
            "How hard the agent thinks. Models differ in what they have; with pi, a session keeps the one it started with.",
          ),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema that the answer must match; output is then JSON text. Only for claude and codex.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to continue: the sessionId of an earlier result. By default each run has its own.",
        ),
        codeRemote: z.string().max(2048).refine(
          isSafeUrl,
          "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
        ).optional().describe(
          "Git repository to work on. The agent's changes are pushed there. Needs codeToken and codeCommit.",
        ),
        codeToken: z.string().regex(CODE_TOKEN, CODE_TOKEN_RULE).optional()
          .meta({ sensitive: true }).describe(
            "Token that can read and push to codeRemote. Swamp does not store it; use a vault reference or another behavior's output.",
          ),
        codeCommit: z.string().regex(
          /^[0-9a-f]{40}$/,
          "Use a full commit id of 40 characters.",
        ).optional().describe(
          "Full id of the commit to start from. A branch on codeRemote must have it.",
        ),
        codeBranch: z.string().min(1).max(200).optional().describe(
          "Branch for the result: a new one, or one that is at codeCommit. Defaults to agent/<operation id>.",
        ),
        readOnly: z.boolean().default(false).describe(
          "The agent can read the code but not change it, and nothing is pushed.",
        ),
        waitTimeoutMs: z.number().int().min(1).max(2_147_483_647)
          .default(1_800_000).describe("Limit for the whole wait."),
      }),
      execute: run,
    },
    submit: {
      description: "Start a prompt without waiting for its result",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Name of the run and its result. Defaults to one made from the prompt. The same name continues an unfinished run.",
        ),
        prompt: z.string().min(1).meta({ data: true }),
        model: z.string().min(1).max(256).optional().describe(
          "Model for this prompt. A session keeps the one it started with.",
        ),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional()
          .describe(
            "How hard the agent thinks. Models differ in what they have; with pi, a session keeps the one it started with.",
          ),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe(
          "JSON Schema that the answer must match; output is then JSON text. Only for claude and codex.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to continue: the sessionId of an earlier result. By default each run has its own.",
        ),
        codeRemote: z.string().max(2048).refine(
          isSafeUrl,
          "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
        ).optional().describe(
          "Git repository to work on. The agent's changes are pushed there. Needs codeToken and codeCommit.",
        ),
        codeToken: z.string().regex(CODE_TOKEN, CODE_TOKEN_RULE).optional()
          .meta({ sensitive: true }).describe(
            "Token that can read and push to codeRemote. Swamp does not store it; use a vault reference or another behavior's output.",
          ),
        codeCommit: z.string().regex(
          /^[0-9a-f]{40}$/,
          "Use a full commit id of 40 characters.",
        ).optional().describe(
          "Full id of the commit to start from. A branch on codeRemote must have it.",
        ),
        codeBranch: z.string().min(1).max(200).optional().describe(
          "Branch for the result: a new one, or one that is at codeCommit. Defaults to agent/<operation id>.",
        ),
        readOnly: z.boolean().default(false).describe(
          "The agent can read the code but not change it, and nothing is pushed.",
        ),
      }),
      execute: submit,
    },
    wait: {
      description: "Collect the result of a recorded prompt",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Run to collect. Defaults to the one recorded last. Name it after a process was killed.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Needed only after a process was killed, if the run was given one.",
        ),
        codeToken: z.string().regex(CODE_TOKEN, CODE_TOKEN_RULE).optional()
          .meta({ sensitive: true }).describe(
            "Lets a run go on whose code could not be cloned or pushed, without asking the agent again.",
          ),
        waitTimeoutMs: z.number().int().min(1).max(2_147_483_647)
          .default(1_800_000).describe("Limit for the whole wait."),
      }),
      execute: wait,
    },
    review: {
      description: "Review a diff or files, and record a verdict",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Name of the review and its result. Defaults to one made from the prompt. The same name continues an unfinished review.",
        ),
        prompt: z.string().min(1).optional().meta({ data: true }).describe(
          "What to look for. Give this or promptFile.",
        ),
        promptFile: z.string().min(1).optional().describe(
          "File on this machine with what to look for.",
        ),
        diff: z.string().min(1).optional().meta({ data: true }).describe(
          "Changes to review. Give this or files.",
        ),
        files: z.array(z.string().min(1)).optional().describe(
          "Paths of files to review in the code at codeCommit.",
        ),
        model: z.string().min(1).max(256).optional().describe(
          "Model for this review.",
        ),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional()
          .describe(
            "How hard the agent thinks. Models differ in what they have.",
          ),
        codeRemote: z.string().max(2048).refine(
          isSafeUrl,
          "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
        ).optional().describe(
          "Git repository that the agent can read, and not change. Needs codeToken and codeCommit.",
        ),
        codeToken: z.string().regex(CODE_TOKEN, CODE_TOKEN_RULE).optional()
          .meta({ sensitive: true }).describe(
            "Token that can read codeRemote. Swamp does not store it; use a vault reference or another behavior's output.",
          ),
        codeCommit: z.string().regex(
          /^[0-9a-f]{40}$/,
          "Use a full commit id of 40 characters.",
        ).optional().describe(
          "Full id of the commit to read. A branch on codeRemote must have it.",
        ),
        waitTimeoutMs: z.number().int().min(1).max(2_147_483_647)
          .default(1_800_000).describe("Limit for the whole wait."),
      }),
      execute: review,
    },
    abort: {
      description: "Stop a run and record how it ended",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Run to stop. Defaults to the one recorded last.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Needed only after a process was killed, if the run was given one.",
        ),
        waitTimeoutMs: z.number().int().min(1).max(2_147_483_647)
          .default(600_000).describe(
            "Limit for the wait until it has stopped. A clone is finished first.",
          ),
      }),
      execute: abort,
    },
    messages: {
      description: "Read the messages of a session",
      kind: "read",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Run whose session to read. Defaults to the one recorded last.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to read: the sessionId of a result.",
        ),
      }),
      execute: messages,
    },
    deleteSession: {
      description: "Delete a finished session from the app, for good",
      // Swamp's delete kind marks every resource of the model deleted; this
      // model keeps every session's records, so avoid it here.
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Run whose session to delete, with every other run in it.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to delete: the sessionId of a result.",
        ),
        discardChanges: z.boolean().default(false).describe(
          "Also delete changes that could not be pushed, and results that were not collected.",
        ),
      }),
      execute: deleteSession,
    },
  },
};

rejectUnknownArguments(behavior);
