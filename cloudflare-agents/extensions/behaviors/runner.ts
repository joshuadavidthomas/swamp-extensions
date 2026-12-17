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
  type Prompt,
} from "./_lib/operations.ts";
import {
  isAppUrl,
  OperationRecordSchema,
  RunResultSchema,
} from "./_lib/schemas.ts";

type RunArgs = Prompt & { waitTimeoutMs: number };
interface WaitArgs {
  name?: string;
  waitTimeoutMs: number;
}

async function submit(
  args: Prompt,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx);
  const { operation, handle } = await operations.send(
    await operations.record(args),
  );
  ctx.logger.info("The app has operation {name}", { name: operation.name });
  return { dataHandles: [handle] };
}

async function wait(
  { name, waitTimeoutMs }: WaitArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx);
  const found = await operations.find(name);
  if (!found) {
    throw new CloudflareAgentsError(
      name === undefined
        ? "This behavior has not recorded any run."
        : `There is no run named "${name}", here or in the app. If a process was killed before it sent the prompt, run it again with the same name.`,
    );
  }
  const { operation } = await operations.send(found);
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
}

async function run(
  { waitTimeoutMs, ...prompt }: RunArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const operations = new Operations(ctx);
  const { operation } = await operations.send(await operations.record(prompt));
  ctx.logger.info("Waiting for operation {name}", { name: operation.name });
  return { dataHandles: [await operations.collect(operation, waitTimeoutMs)] };
}

/** Runs prompts on one agent app and records what it answers. */
export const behavior = {
  type: "@josh/cloudflare-agents/runner",
  version: "2026.12.17.1",
  globalArguments: z.object({
    url: z.string().refine(
      isAppUrl,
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
      description: "Run a prompt and record its result",
      kind: "action",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional().describe(
          "Name of the run and its result. Defaults to one made from the prompt. The same name continues an unfinished run.",
        ),
        prompt: z.string().min(1).meta({ data: true }),
        model: z.string().min(1).max(256).optional().describe(
          "Workers AI model id for this prompt.",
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
        waitTimeoutMs: z.number().int().min(1).max(2_147_483_647)
          .default(1_800_000).describe("Limit for the whole wait."),
      }),
      execute: wait,
    },
  },
};

rejectUnknownArguments(behavior);
