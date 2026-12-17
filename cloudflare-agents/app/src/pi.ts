// SPDX-License-Identifier: MIT
/** The Pi agent: Pi's loop in a Durable Object, on Workers AI. @module */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  type EntryRecord,
  Harness,
} from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { z } from "zod";
import { SessionAgent } from "./agent.ts";
import {
  ApiError,
  type OperationDetails,
  type Receipt,
  type SubmitRequest,
  type TranscriptMessage,
} from "./protocol.ts";

/** Transcript entry of a submitted prompt. It says whose prompt it is. */
const PROMPT_KIND = "swamp.prompt";
const PromptData = z.object({ operationId: z.string() });
const PAGE = 100;
const MAX_ERROR_LENGTH = 2_000;

/** A failed request, as `agents/models/pi-ai` records it. */
const ErrorDetails = z.object({
  code: z.string().optional(),
  status: z.number().optional(),
});

function promptOf(entry: EntryRecord): string | undefined {
  return entry.kind === PROMPT_KIND
    ? PromptData.safeParse(entry.data).data?.operationId
    : undefined;
}

function textOf({ content }: Message): string {
  if (!Array.isArray(content)) return content;
  return content.map((part) => part.type === "text" ? part.text : "").join("");
}

const isAssistant = (message: Message): message is AssistantMessage =>
  message.role === "assistant";

function stoppedOnCapacity(message: AssistantMessage): boolean {
  return (message.diagnostics ?? []).some(({ details }) => {
    const { code, status } = ErrorDetails.safeParse(details).data ?? {};
    return code === "rate-limit" || status === 429 || status === 529;
  });
}

/** Add up what the model reported; nothing when it reported no tokens. */
function usageOf(messages: AssistantMessage[]): OperationDetails["usage"] {
  const sum = (pick: (usage: AssistantMessage["usage"]) => number) =>
    messages.reduce((total, { usage }) => total + pick(usage), 0);
  if (sum((usage) => usage.totalTokens) === 0) return undefined;
  const reasoning = messages.some(({ usage }) => usage.reasoning !== undefined);
  // Pi prices tokens from its catalog; zero means it has no price.
  const costUsd = sum((usage) => usage.cost.total);
  return {
    inputTokens: sum((usage) => usage.input),
    outputTokens: sum((usage) => usage.output),
    cacheReadTokens: sum((usage) => usage.cacheRead),
    cacheWriteTokens: sum((usage) => usage.cacheWrite),
    reasoningOutputTokens: reasoning
      ? sum((usage) => usage.reasoning ?? 0)
      : undefined,
    costUsd: costUsd > 0 ? costUsd : undefined,
    numTurns: messages.length,
  };
}

/** Pi, at `/v1/agents/pi-agent/<session>`. */
export class PiAgent extends SessionAgent {
  readonly ai = createAI({ binding: this.env.AI });
  readonly models = createModels();
  readonly registry = createRegistry();

  readonly harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      this.models.setProvider(this.ai.provider);
      return Harness.open(
        storage,
        instrument({
          models: this.models,
          registry: this.registry,
          // Otherwise a prompt queued behind a failed run never settles.
          settings: { afterFailedRun: "withdraw" },
          onReport: (report) => console.warn("Pi report", report.kind),
        }),
        context,
      );
    },
    defaults: { model: this.ai(this.env.PI_MODEL) },
  });

  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  protected async prepare({ model }: SubmitRequest): Promise<void> {
    if (model !== undefined) await this.#useModel(model);
  }

  protected async start(
    { operationId, prompt }: SubmitRequest,
  ): Promise<Receipt> {
    const { accepted } = await this.harness.submit(prompt, {
      operationId,
      entry: { kind: PROMPT_KIND, data: { operationId } },
    });
    return { operationId, session: this.ctx.id.name!, accepted };
  }

  /**
   * Pi keeps the model with the session, and prompts already queued would
   * switch too. So a model is chosen when the session is created, and only then.
   */
  async #useModel(id: string): Promise<void> {
    const model = this.ai.provider.getModels().find((item) => item.id === id);
    if (!model) {
      throw new ApiError(400, "unknown_model", `Unknown model ${id}.`);
    }
    const ref = { provider: model.provider, modelId: model.id };
    const { created } = await this.harness.root({ agent: { model: ref } });
    if (created) return;
    const root = await (await this.harness.pi()).root(BACKGROUND_CONTEXT);
    const current = (await root.agent(BACKGROUND_CONTEXT)).model?.modelId;
    if (current !== id) {
      throw new ApiError(
        409,
        "session_model_fixed",
        `This session already uses ${current}. Start a new session for ${id}.`,
      );
    }
  }

  protected async details(operationId: string): Promise<OperationDetails> {
    const messages = (await this.#runOf(operationId))
      .flatMap((entry) => entry.model ?? []).filter(isAssistant);
    const last = messages.at(-1);
    if (!last) return {};
    return {
      model: last.model,
      usage: usageOf(messages),
      error: last.errorMessage?.slice(0, MAX_ERROR_LENGTH),
      truncated: last.stopReason === "length" || undefined,
      capacityStop: stoppedOnCapacity(last) || undefined,
    };
  }

  /** The entries from an operation's prompt up to the next prompt. */
  async #runOf(operationId: string): Promise<EntryRecord[]> {
    let run: EntryRecord[] = [];
    for await (const entry of this.#newestFirst()) {
      const prompt = promptOf(entry);
      if (prompt === operationId) return run.reverse();
      if (prompt === undefined) run.push(entry);
      else run = [];
    }
    return [];
  }

  async *#newestFirst(): AsyncGenerator<EntryRecord> {
    const session = this.harness.session();
    let before: EntryRecord["id"] | undefined;
    for (;;) {
      const { items } = await session.entries(
        before === undefined ? {} : { maxEntryId: before },
        PAGE,
      );
      const fresh = items.filter((entry) => entry.id !== before);
      if (fresh.length === 0) return;
      yield* fresh;
      before = fresh.at(-1)!.id;
    }
  }

  protected async transcript(): Promise<TranscriptMessage[]> {
    const messages: TranscriptMessage[] = [];
    for await (const entry of this.#newestFirst()) {
      const operationId = promptOf(entry);
      for (const message of entry.model ?? []) {
        const answer = isAssistant(message) ? message : undefined;
        messages.push({
          id: String(entry.id),
          role: message.role,
          text: textOf(message),
          operationId,
          stopReason: answer?.stopReason,
          error: answer?.errorMessage,
        });
      }
    }
    return messages.reverse();
  }
}
