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
import { CloudflareAgentsError } from "./_lib/errors.ts";
import {
  type BehaviorContext,
  type MethodResult,
  Operations,
  type StoredOperation,
} from "./_lib/operations.ts";
import {
  isSafeUrl,
  OperationRecordSchema,
  RunResultSchema,
} from "./_lib/schemas.ts";

/** A prompt as the methods take it. Their inputs are flat, so `--input` works. */
interface PromptArgs {
  name?: string;
  prompt: string;
  model?: string;
  session?: string;
  codeRemote?: string;
  codeToken?: string;
  codeCommit?: string;
  codeBranch?: string;
}
type RunArgs = PromptArgs & { waitTimeoutMs: number };
interface WaitArgs {
  name?: string;
  session?: string;
  codeToken?: string;
  waitTimeoutMs: number;
}

/** Record a prompt and make sure the app has it. */
async function start(
  args: PromptArgs,
  ctx: BehaviorContext,
): Promise<StoredOperation & { operations: Operations }> {
  const { name, prompt, model, session, codeToken } = args;
  const { codeRemote: remote, codeCommit: commit, codeBranch: branch } = args;
  const given = [remote, codeToken, commit]
    .filter((part) => part !== undefined).length;
  if (given % 3 !== 0 || (branch !== undefined && given === 0)) {
    throw new CloudflareAgentsError(
      "Give codeRemote, codeToken, and codeCommit together, or none of them.",
    );
  }
  const code = remote !== undefined && commit !== undefined
    ? { remote, commit, branch }
    : undefined;
  const operations = new Operations(ctx, codeToken);
  const recorded = await operations
    .record({ name, prompt, model, session, code });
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

async function wait(
  { name, session, codeToken, waitTimeoutMs }: WaitArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx, codeToken);
  const found = await operations.find(name, session);
  if (!found) {
    throw new CloudflareAgentsError(
      name === undefined
        ? "This behavior has not recorded any run."
        : `There is no run named "${name}", here or in the app. If a process was killed before it sent the prompt, run it again with the same name. If the prompt was sent with a session, give wait the same one.`,
    );
  }
  const { operation } = await operations.send(found);
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
}

async function run(
  { waitTimeoutMs, ...prompt }: RunArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const { operations, operation } = await start(prompt, ctx);
  ctx.logger.info("Waiting for operation {name}", { name: operation.name });
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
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
    provider: z.enum(["pi"]).default("pi").describe("Agent that runs prompts."),
    defaultModel: z.string().min(1).max(256).optional().describe(
      "Workers AI model id for prompts that name none. Defaults to the app's.",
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
          "Workers AI model id for this prompt.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to continue: the sessionId of an earlier result. By default each run has its own.",
        ),
        codeRemote: z.string().max(2048).refine(
          isSafeUrl,
          "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
        ).optional().describe(
          "Git repository to work on. The agent gets file tools, and its changes are pushed there. Needs codeToken and codeCommit.",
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
          "Workers AI model id for this prompt.",
        ),
        session: z.string().regex(SESSION).optional().describe(
          "Session to continue: the sessionId of an earlier result. By default each run has its own.",
        ),
        codeRemote: z.string().max(2048).refine(
          isSafeUrl,
          "Use an https URL without credentials, query, or fragment. Plain http works only for this machine.",
        ).optional().describe(
          "Git repository to work on. The agent gets file tools, and its changes are pushed there. Needs codeToken and codeCommit.",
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
  },
};

rejectUnknownArguments(behavior);
