// SPDX-License-Identifier: MIT
/**
 * Claude Code and Codex, each in a container of the session's own, through the
 * SDK's `ContainerHarness`. The container has no credentials: the model's key
 * is added to its requests on their way out, and this object does all that the
 * Git token is for.
 *
 * @module
 */
import {
  claudeCode,
  codex,
  type ContainerAgent,
  containerAgent,
  ContainerHarness,
} from "agents/harness/container";
import { Lifecycle } from "agents/lifecycle";
import {
  type Answer,
  type Prompt,
  type SessionOptions,
  START_PREFIX,
} from "../container/turn.ts";
import { type Ask, SessionAgent } from "./agent.ts";
import { ContainerWorkspace } from "./container_workspace.ts";
import { egressOf } from "./egress.ts";
import {
  ApiError,
  type Outcome,
  type SubmitRequest,
  type TranscriptMessage,
} from "./protocol.ts";
import {
  connectionOf,
  type ContainerProvider,
  type ModelConnection,
  providerOff,
} from "./providers.ts";
import { CodeError } from "./remote.ts";

const MODEL_KEY = "session:model";
const IDLE_MS = 10 * 60_000;
const MAX_ERROR_LENGTH = 2_000;

/** No reports home, and no updates: the container cannot reach either. */
const QUIET = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
};

const INSTRUCTIONS = {
  code:
    "You work on a checked-out Git repository in /workspace. When you finish, all changes to its files are committed and pushed for you, except files that .gitignore excludes. Commits and branches that you make yourself are not used. End with a short summary of what you changed, and say what still needs to be run or checked.",
  review:
    "You look at a checked-out Git repository in /workspace. You cannot change its files.",
  plain: "",
} as const;
const OFFLINE = "Your commands cannot reach the Internet.";

/** The SDK's own setup for each program: its placeholder key and its route. */
const PRESETS = { claude: claudeCode, codex } satisfies Record<
  ContainerProvider,
  (connection: ModelConnection) => ContainerAgent
>;

/** Fields that only say something when the harness's own word does not. */
function answerOf(text: string | undefined): Answer | undefined {
  if (!text?.startsWith("{")) return undefined;
  return JSON.parse(text) as Answer;
}

abstract class ContainerSessionAgent extends SessionAgent {
  protected abstract readonly provider: ContainerProvider;
  abstract override readonly harness: ContainerHarness;

  protected createHarness(provider: ContainerProvider): ContainerHarness {
    const { env, ctx } = this;
    const internet = env.CONTAINER_INTERNET === "true";
    const found = connectionOf(env, provider);
    const preset = PRESETS[provider](found?.connection ?? {});
    const optionsOf = (): SessionOptions => {
      const instructions = [
        INSTRUCTIONS[this.kind ?? "plain"],
        internet ? "" : OFFLINE,
      ].filter(Boolean).join(" ");
      return { instructions, readOnly: this.kind === "review", internet };
    };
    return new ContainerHarness({
      container: ctx.container!,
      agent: containerAgent({
        // Without a container this object only says that the agent is off.
        image: ctx.container?.images.agent ?? "",
        adapter: provider,
        env: { ...preset.env, ...QUIET },
        egress: preset.egress,
        model: found?.defaultModel,
      }),
      egress: egressOf(
        ctx.exports.ModelEgress,
        env.ALLOW_LOCAL_REMOTES === "true",
      ),
      instance: (env.CONTAINER_SIZE ?? "standard-1") as "standard-1",
      enableInternet: internet,
      idleTimeoutMs: IDLE_MS,
      // Read each time a session is opened, when its kind is known.
      defaults: {
        get options() {
          return { ...optionsOf() };
        },
      },
      onContainerLost: "fail",
    });
  }

  #workspace?: ContainerWorkspace;
  protected place(): ContainerWorkspace {
    return this.#workspace ??= new ContainerWorkspace({
      container: this.ctx.container!,
      kv: this.ctx.storage.kv,
      start: () => this.#startContainer(),
    });
  }

  /**
   * Make sure that the harness's container runs. The SDK starts one only for a
   * prompt, so this sends one that the agent never sees.
   */
  async #startContainer(): Promise<void> {
    const operationId = START_PREFIX + crypto.randomUUID();
    await this.harness.submit("start", { operationId });
    const { status, reason } = await this.harness.wait(operationId);
    if (status === "done") return;
    const error = answerOf(reason)?.error ?? reason;
    throw new CodeError("failed", `The container did not start: ${error}`);
  }

  protected async prepare({ model }: SubmitRequest): Promise<void> {
    const found = connectionOf(this.env, this.provider);
    if (!found || !this.ctx.container) throw providerOff(this.provider);
    const { kv } = this.ctx.storage;
    const fixed = kv.get<string>(MODEL_KEY);
    if (fixed === undefined) {
      const chosen = model ?? found.defaultModel;
      await this.harness.session().setModel(chosen);
      kv.put(MODEL_KEY, chosen);
    } else if (model !== undefined && model !== fixed) {
      throw new ApiError(
        409,
        "session_model_fixed",
        `This session already uses ${fixed}. Start a new session for ${model}.`,
      );
    }
  }

  protected async start(
    { operationId, prompt, effort, outputSchema }: Ask,
  ): Promise<{ accepted: boolean }> {
    const envelope: Prompt = { prompt, effort, outputSchema };
    return await this.harness.submit(JSON.stringify(envelope), { operationId });
  }

  protected async outcome(operationId: string): Promise<Outcome> {
    const { status, text, reason } = await this.harness.wait(operationId);
    const answer = answerOf(status === "done" ? text : reason);
    if (!answer) return { status, reason };
    return {
      ...answer,
      status,
      error: answer.error?.slice(0, MAX_ERROR_LENGTH),
      reason: status === "done" ? undefined : "failed",
    };
  }

  protected async transcript(): Promise<TranscriptMessage[]> {
    const messages = await this.harness.messages();
    return messages.flatMap(({ id, role, parts, operationId }) => {
      if (operationId?.startsWith(START_PREFIX)) return [];
      const text = parts.map((part) => part.type === "text" ? part.text : "")
        .join("");
      if (role !== "user") return { id, role, text };
      const { prompt } = JSON.parse(text) as Prompt;
      return { id, role, text: prompt, operationId };
    });
  }
}

/** Claude Code, at `/v3/agents/claude-agent/<session>`. */
export class ClaudeAgent extends ContainerSessionAgent {
  protected readonly provider = "claude";
  readonly harness = this.createHarness("claude");
  readonly lifecycle = Lifecycle.install(this).use(this.harness)
    .use(this.code.tasks);
}

/** Codex, at `/v3/agents/codex-agent/<session>`. */
export class CodexAgent extends ContainerSessionAgent {
  protected readonly provider = "codex";
  readonly harness = this.createHarness("codex");
  readonly lifecycle = Lifecycle.install(this).use(this.harness)
    .use(this.code.tasks);
}
