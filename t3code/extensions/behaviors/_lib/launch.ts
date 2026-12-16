// SPDX-License-Identifier: MIT
/** Turns method arguments into thread launches and messages. @module */
import type { BehaviorContext } from "./behavior.ts";
import { buildPrompt, type PromptInput, titleFrom } from "./prompts.ts";
import type { ModelSelection, WorkspaceStrategy } from "./schemas.ts";

/** Thread settings shared by methods that start one. */
export interface LaunchArgs extends PromptInput {
  projectId?: string;
  scratch?: boolean;
  title?: string;
  generateTitle?: boolean;
  modelSelection?: ModelSelection;
  runtimeMode?: string;
  interactionMode?: string;
  workspaceStrategy?: WorkspaceStrategy;
  outputSchema?: object;
  clientRequestId?: string;
}

/** Message settings shared by methods that send one. */
export interface SendArgs extends PromptInput {
  mode?: string;
  freshContext?: boolean;
  outputSchema?: object;
  clientRequestId?: string;
}

/** Arguments of `t3_thread_launch`. */
export interface LaunchRequest
  extends Omit<LaunchArgs, keyof PromptInput | "title"> {
  title: string;
  message: string;
}

/** Arguments of `t3_thread_send`. */
export interface SendRequest extends Omit<SendArgs, keyof PromptInput> {
  threadId: string;
  message: string;
}

/** Build `t3_thread_launch` arguments. */
export async function launchArgs(
  args: LaunchArgs,
  { repoDir }: Pick<BehaviorContext, "repoDir">,
): Promise<LaunchRequest> {
  const message = await buildPrompt(args, repoDir);
  return {
    projectId: args.projectId,
    scratch: args.scratch,
    title: args.title ?? titleFrom(message),
    generateTitle: args.generateTitle,
    modelSelection: args.modelSelection,
    runtimeMode: args.runtimeMode,
    interactionMode: args.interactionMode,
    workspaceStrategy: args.workspaceStrategy,
    outputSchema: args.outputSchema,
    clientRequestId: args.clientRequestId,
    message,
  };
}

/** Build `t3_thread_send` arguments. */
export async function sendArgs(
  threadId: string,
  args: SendArgs,
  { repoDir }: Pick<BehaviorContext, "repoDir">,
): Promise<SendRequest> {
  return {
    threadId,
    message: await buildPrompt(args, repoDir),
    mode: args.mode,
    freshContext: args.freshContext,
    outputSchema: args.outputSchema,
    clientRequestId: args.clientRequestId,
  };
}
