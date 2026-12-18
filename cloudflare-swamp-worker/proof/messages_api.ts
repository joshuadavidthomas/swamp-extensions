/** The Anthropic Messages API part of the scripted model. */

import { MESSAGE, type ModelServer } from "./model_server.ts";

interface Block {
  type: string;
  tool_use_id?: string;
  content?: string | { text?: string }[];
}

interface MessagesRequest {
  messages: { role: string; content: string | Block[] }[];
  tools?: { name: string }[];
}

/** Text of a tool result, which comes as a string or as blocks. */
function textOf({ content }: Block): string {
  if (!Array.isArray(content)) return content ?? "";
  return content.map(({ text }) => text ?? "").join("\n");
}

export async function messages(
  request: Request,
  model: ModelServer,
): Promise<Response> {
  const body = await request.json() as MessagesRequest;
  model.authorizations.push(request.headers.get("x-api-key"));
  if (!model.command) {
    return Response.json({
      type: "error",
      error: { type: "invalid_request_error", message: "refused" },
    }, { status: 400 });
  }
  const tools = (body.tools ?? []).map(({ name }) => name);
  // Claude Code also asks for things such as a title, without tools.
  if (!tools.includes("Bash")) return reply({ type: "text", text: "Sample" });

  const results = body.messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.filter(({ type }) => type === "tool_result")
      : []
  );
  const latest = results.at(-1);
  if (latest) {
    const isRead = results.length <= model.reads.length;
    (isRead ? model.contents : model.outputs).push(textOf(latest));
  }
  if (results.length < model.reads.length) {
    return reply({
      type: "tool_use",
      name: "Read",
      input: { file_path: model.reads[results.length] },
    });
  }
  if (results.length > model.reads.length) {
    return reply({ type: "text", text: MESSAGE });
  }
  return reply({
    type: "tool_use",
    name: "Bash",
    input: { command: model.command, description: "Scripted" },
  });
}

type Answer =
  | { type: "text"; text: string }
  | { type: "tool_use"; name: string; input: Record<string, string> };

function reply(answer: Answer): Response {
  const isTool = answer.type === "tool_use";
  const events = [
    {
      type: "message_start",
      message: {
        id: `msg_${crypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: "scripted",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: isTool
        ? {
          type: "tool_use",
          id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`,
          name: answer.name,
          input: {},
        }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: isTool
        ? {
          type: "input_json_delta",
          partial_json: JSON.stringify(answer.input),
        }
        : { type: "text_delta", text: answer.text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: isTool ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 10 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) =>
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    ).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
