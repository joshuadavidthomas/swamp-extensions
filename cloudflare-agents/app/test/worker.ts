// SPDX-License-Identifier: MIT
/** The app with a scripted model in place of Workers AI. @module */
import app from "../src/index.ts";
import { PiAgent as RealPiAgent } from "../src/pi.ts";

/** Replies to one model request. */
export type Answer = () => Response | Promise<Response>;

/** The parts of a streamed chunk that differ. */
interface Chunk {
  choices?: {
    index: number;
    delta: { role?: string; content?: string };
    finish_reason?: string;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/** Stream an answer in the format Workers AI uses. */
export function says(text: string, finish = "stop"): Answer {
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
  return () =>
    new Response(
      chunk({
        choices: [{ index: 0, delta: { role: "assistant", content: text } }],
      }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
        chunk({ usage }) + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
}

/** The scripted model. Tests set `answer`; `models` lists each request's model. */
export const ai = {
  models: [] as string[],
  answer: says("4"),
  reset(): void {
    this.models = [];
    this.answer = says("4");
  },
};

const binding = {
  aiGatewayLogId: null,
  run: (model: string) => {
    ai.models.push(model);
    return Promise.resolve(ai.answer());
  },
};

export class PiAgent extends RealPiAgent {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, Object.assign({}, env, { AI: binding }));
  }
}

export default app;
