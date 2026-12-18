// SPDX-License-Identifier: MIT
/** The app with a scripted model in place of Workers AI. @module */
import app from "../src/index.ts";
import { PiAgent as RealPiAgent } from "../src/pi.ts";
import { ARTIFACTS } from "./artifacts.ts";

export { WorkspaceProxy, WorkspaceServiceProxy } from "@cloudflare/computer";

/** The parts of a model request a test looks at. */
export interface ModelRequest {
  messages: { role: string; content?: unknown }[];
  tools?: { function: { name: string; description?: string } }[];
}

/** Replies to one model request. */
export type Answer = (request: ModelRequest) => Response | Promise<Response>;

/** A value in a tool call's arguments. */
export type ToolValue =
  | string
  | number
  | boolean
  | null
  | ToolValue[]
  | { [key: string]: ToolValue };

/** A tool call's arguments. */
export type ToolArgs = { [key: string]: ToolValue };

/** One tool call the scripted model makes. */
export type ToolCall = [name: string, args: ToolArgs];

/** The parts of a streamed chunk that differ. */
interface Chunk {
  choices?: {
    index: number;
    delta: {
      role?: string;
      content?: string;
      tool_calls?: {
        index: number;
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    };
    finish_reason?: string;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

let toolCalls = 0;

/** Stream an answer in the format Workers AI uses. */
function stream(
  text: string,
  finish: string,
  tools: ToolCall[] = [],
): Response {
  const chunk = (fields: Chunk) =>
    `data: ${
      JSON.stringify({
        id: "chat-1",
        object: "chat.completion.chunk",
        model: "fake",
        choices: [],
        ...fields,
      })
    }\n\n`;
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
  const tool_calls = tools.map(([name, args], index) => ({
    index,
    id: `call-${++toolCalls}`,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  }));
  const delta = {
    role: "assistant",
    content: text,
    ...(tools.length && { tool_calls }),
  };
  return new Response(
    chunk({ choices: [{ index: 0, delta }] }) +
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
      chunk({ usage }) + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** A model that answers with this text. */
export const says = (text: string, finish = "stop"): Answer => () =>
  stream(text, finish);

/**
 * A model that makes these rounds of tool calls, then answers. It goes by what
 * is in the request, so it carries on where it was after a restart.
 */
export const uses = (...rounds: ToolCall[][]): Answer => ({ messages }) => {
  const start = messages.findLastIndex(({ role }) => role === "user");
  const round = messages.slice(start)
    .filter(({ role }) => role === "assistant").length;
  const tools = rounds[round];
  return tools ? stream("", "tool_calls", tools) : stream("Finished.", "stop");
};

/** The scripted model. Tests set `answer`; the lists have every request. */
export const ai = {
  models: [] as string[],
  requests: [] as ModelRequest[],
  answer: says("4"),
  reset(): void {
    this.models = [];
    this.requests = [];
    this.answer = says("4");
  },
};

const binding = {
  aiGatewayLogId: null,
  run: (
    model: string,
    request: ModelRequest,
    { signal }: { signal?: AbortSignal } = {},
  ) => {
    ai.models.push(model);
    ai.requests.push(request);
    const { promise, reject } = Promise.withResolvers<never>();
    signal?.addEventListener("abort", () => reject(signal.reason));
    return Promise.race([ai.answer(request), promise]);
  },
};

export class PiAgent extends RealPiAgent {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, Object.assign({}, env, { AI: binding, ARTIFACTS }));
  }
}

export default app;
