/**
 * A scripted stand-in for a model behind the OpenAI Responses API, for Codex,
 * and the Anthropic Messages API, for Claude Code.
 *
 * Each agent run gets the same two turns: first a call to the shell tool the
 * client offers, then, once the client sends the command's output back, a
 * closing message. The client runs the command for real.
 */

import { messages } from "./messages_api.ts";

interface Tool {
  type: string;
  name?: string;
}

interface InputItem {
  type: string;
  /** Codex sends a command's output as text. */
  output?: string;
}

export interface ModelServer {
  readonly port: number;
  /**
   * The shell command the next agent run is told to execute. When empty, the
   * model refuses the request.
   */
  command: string;
  /**
   * Files Claude's own Read tool is told to open before that. Codex has no such
   * tool: it reads files with commands.
   */
  reads: string[];
  /** What each executed command printed, oldest first. */
  readonly outputs: string[];
  /** What each of Claude's reads returned. */
  readonly contents: string[];
  /** The key or Authorization header of every request. */
  readonly authorizations: (string | null)[];
  stop(): Promise<void>;
}

export const MESSAGE = "Edited the files.";

export function startModelServer(command: string): ModelServer {
  const outputs: string[] = [];
  const contents: string[] = [];
  const authorizations: (string | null)[] = [];

  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname.endsWith("/messages")) {
        return await messages(request, model);
      }
      if (request.method !== "POST" || !pathname.endsWith("/responses")) {
        await request.body?.cancel();
        return new Response("not found", { status: 404 });
      }
      authorizations.push(request.headers.get("authorization"));
      const body = await request.json() as {
        input: InputItem[];
        tools?: Tool[];
      };

      if (!model.command) {
        return Response.json(
          { error: { message: "refused", type: "invalid_request_error" } },
          { status: 400 },
        );
      }

      const result = body.input.findLast((item) =>
        item.type === "function_call_output"
      );
      if (result) {
        outputs.push(result.output ?? "");
        return stream({
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: MESSAGE, annotations: [] }],
        });
      }

      const call = shellCall(body.tools ?? [], model.command);
      if (!call) {
        const names = (body.tools ?? []).map((tool) => tool.name ?? tool.type);
        return new Response(
          `no shell tool this script knows among: ${names.join(", ")}`,
          { status: 400 },
        );
      }
      return stream({
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        status: "completed",
        ...call,
      });
    },
  );

  const model: ModelServer = {
    port: (server.addr as Deno.NetAddr).port,
    command,
    reads: [],
    outputs,
    contents,
    authorizations,
    stop: () => server.shutdown(),
  };
  return model;
}

/** Codex names its shell tool differently by model and version. */
function shellCall(tools: Tool[], command: string) {
  const names = tools.map((tool) => tool.name);
  if (names.includes("exec_command")) {
    return {
      name: "exec_command",
      arguments: JSON.stringify({ cmd: command, yield_time_ms: 30_000 }),
    };
  }
  if (names.includes("shell_command")) {
    return { name: "shell_command", arguments: JSON.stringify({ command }) };
  }
  return undefined;
}

interface OutputItem {
  type: "message" | "function_call";
  id: string;
  status: "completed";
  role?: "assistant";
  content?: { type: "output_text"; text: string; annotations: string[] }[];
  call_id?: string;
  name?: string;
  arguments?: string;
}

function stream(item: OutputItem): Response {
  const id = `resp_${crypto.randomUUID()}`;
  const usage = {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 110,
  };
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, usage } },
  ];
  return new Response(
    events.map((event) =>
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    ).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
