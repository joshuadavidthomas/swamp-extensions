// SPDX-License-Identifier: MIT
/**
 * A scripted stand-in for the model providers: Anthropic's Messages API for
 * Claude Code, and OpenAI's Responses API for Codex. The prompt is the script,
 * one line for each thing the model does:
 *
 *   RUN: <command>    call the shell tool
 *   SAY: <text>       answer with this; without it, with what the commands gave
 *   FAIL: <status>    refuse the request
 *
 * It keeps no state, so a run goes on after anything was restarted.
 *
 * @module
 */
import { z } from "npm:zod@4";

const ContentSchema = z.json();
type Content = z.output<typeof ContentSchema>;

const Blocks = z.union([
  z.string().transform((text) => [{ type: "text", text }]),
  z.array(z.looseObject({
    type: z.string(),
    text: z.string().optional(),
    content: ContentSchema.optional(),
  })),
]);
const ToolDef = z.looseObject({
  type: z.string().optional(),
  name: z.string().optional(),
  tools: z.array(z.looseObject({
    type: z.string().optional(),
    name: z.string().optional(),
  })).optional(),
});
const Tools = z.array(ToolDef).default([]);
const MessagesSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: Blocks })),
  tools: Tools,
  output_config: z.looseObject({ effort: z.string().optional() }).optional(),
});
const ResponsesSchema = z.object({
  model: z.string(),
  input: z.array(z.looseObject({
    type: z.string(),
    role: z.string().optional(),
    content: Blocks.optional(),
    output: ContentSchema.optional(),
    tools: z.array(ToolDef).optional(),
  })),
  tools: Tools,
  reasoning: z.looseObject({ effort: z.string().optional() }).nullish(),
  text: z.looseObject({ format: z.unknown().optional() }).nullish(),
});

/** What the model does next. */
type Turn =
  | { run: string }
  | { say: string }
  | { fail: number };

/** One request of an agent, as far as a check needs it. */
export interface SeenRequest {
  path: string;
  /** The key it came with. */
  key: string | null;
  model: string;
  effort?: string;
  tools: string[];
  prompt: string;
}

const TextContent = z.union([
  z.string(),
  z.array(z.looseObject({ text: z.string() })).transform((parts) =>
    parts.map(({ text }) => text).join("\n")
  ),
]);

/** Text in a tool's result, whatever its form. */
function textOf(value: Content | undefined): string {
  const text = TextContent.safeParse(value);
  return text.success ? text.data : JSON.stringify(value);
}

/** Read the script, given what its commands have printed so far. */
function next(prompt: string, outputs: string[]): Turn {
  const lines = (word: string) =>
    [...prompt.matchAll(new RegExp(`^${word}: (.*)$`, "gm"))]
      .map(([, rest]) => rest);
  const run = lines("RUN")[outputs.length];
  if (run !== undefined) return { run };
  const [status] = lines("FAIL");
  if (status !== undefined) return { fail: Number(status) };
  return { say: lines("SAY")[0] ?? outputs.join("\n") };
}

const isScript = (text: string) => /^(RUN|SAY|FAIL): /m.test(text);

const refusal = (status: number) =>
  Response.json({
    type: "error",
    error: { type: "scripted", message: `Scripted refusal ${status}` },
  }, { status });

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

interface StreamEvent {
  type: string;
  [field: string]: JsonValue | undefined;
}

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: JsonValue };

type ContentDelta =
  | { type: "text_delta"; text: string }
  | { type: "input_json_delta"; partial_json: string };

interface ShellCall {
  name: string;
  arguments: string;
}

function stream(events: StreamEvent[]): Response {
  return new Response(
    events.map((event) =>
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    ).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** The server, on a free port of this machine. */
export class ModelServer {
  readonly seen: SeenRequest[] = [];
  readonly #server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (request) => this.#answer(request),
  );

  /** With https, as the app wants it; a local app turns that into http. */
  get url(): string {
    return `https://127.0.0.1:${this.#server.addr.port}`;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#server.shutdown();
  }

  async #answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const { headers } = request;
    const body = await request.json().catch(() => undefined);
    if (pathname === "/v1/messages") {
      return this.#messages(
        pathname,
        headers.get("x-api-key"),
        MessagesSchema.parse(body),
      );
    }
    if (pathname === "/responses") {
      return this.#responses(
        pathname,
        headers.get("authorization"),
        ResponsesSchema.parse(body),
      );
    }
    this.seen.push({
      path: pathname,
      key: headers.get("x-api-key") ?? headers.get("authorization"),
      model: "",
      tools: [],
      prompt: "",
    });
    return refusal(404);
  }

  #messages(
    path: string,
    key: string | null,
    { model, messages, tools, output_config }: z.output<typeof MessagesSchema>,
  ): Response {
    const names = tools.map(({ name }) => name ?? "");
    const text = (at: number) =>
      messages[at].content.map((block) => block.text ?? "").join("\n");
    const start = messages.findLastIndex(({ role }, at) =>
      role === "user" && isScript(text(at))
    );
    const prompt = start < 0 ? "" : text(start);
    const effort = output_config?.effort;
    this.seen.push({ path, key, model, effort, tools: names, prompt });
    const outputs = messages.slice(start + 1).flatMap(({ content }) =>
      content.filter(({ type }) => type === "tool_result")
        .map((block) => textOf("content" in block ? block.content : ""))
    );
    const usage = {
      input_tokens: 100,
      output_tokens: 10,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 5,
    };
    const answer = (
      block: ContentBlock,
      delta: ContentDelta,
      stop: string,
    ) =>
      stream([
        {
          type: "message_start",
          message: {
            id: `msg_${crypto.randomUUID()}`,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { ...usage, output_tokens: 1 },
          },
        },
        { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_delta", index: 0, delta },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: stop, stop_sequence: null },
          usage: { output_tokens: 10 },
        },
        { type: "message_stop" },
      ]);
    const say = (text: string) =>
      answer(
        { type: "text", text: "" },
        { type: "text_delta", text },
        "end_turn",
      );
    const use = (name: string, input: JsonValue) =>
      answer(
        {
          type: "tool_use",
          id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`,
          name,
          input: {},
        },
        { type: "input_json_delta", partial_json: JSON.stringify(input) },
        "tool_use",
      );

    // Claude Code also asks for things such as a title, without its tools.
    if (!prompt || !names.includes("Bash")) return say("Sample");
    const turn = next(prompt, outputs);
    if ("fail" in turn) return refusal(turn.fail);
    if ("run" in turn) {
      return use("Bash", { command: turn.run, description: "Scripted" });
    }
    // With a schema, the answer is a tool call too, and then a last word.
    const runs = prompt.match(/^RUN: /gm)?.length ?? 0;
    if (names.includes("StructuredOutput") && outputs.length === runs) {
      return use("StructuredOutput", JSON.parse(turn.say));
    }
    return say(turn.say);
  }

  #responses(
    path: string,
    key: string | null,
    { model, input, tools, reasoning }: z.output<typeof ResponsesSchema>,
  ): Response {
    // Codex sends its tools nested in an `additional_tools` input item.
    const nested = input.filter(({ type }) => type === "additional_tools")
      .flatMap((item) => item.tools ?? []);
    const offered = [...tools, ...nested].flatMap((group) =>
      group.tools ?? [group]
    );
    const names = offered.map(({ name, type }) => name ?? type ?? "");
    const text = (at: number) =>
      (input[at].content ?? []).map((part) => part.text ?? "").join("\n");
    const start = input.findLastIndex(({ role }, at) =>
      role === "user" && isScript(text(at))
    );
    const prompt = start < 0 ? "" : text(start);
    const effort = reasoning?.effort;
    this.seen.push({ path, key, model, effort, tools: names, prompt });
    const outputs = input.slice(start + 1)
      .filter(({ type }) =>
        type === "function_call_output" || type === "custom_tool_call_output"
      )
      .map(({ output }) => textOf(output));
    const turn = next(prompt, outputs);
    if ("fail" in turn) return refusal(turn.fail);
    const custom = names.includes("exec");
    const item = "say" in turn
      ? {
        type: "message",
        id: `msg_${crypto.randomUUID()}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: turn.say, annotations: [] }],
      }
      : custom
      ? {
        type: "custom_tool_call",
        id: `ctc_${crypto.randomUUID()}`,
        call_id: `call_${crypto.randomUUID()}`,
        status: "completed",
        name: "exec",
        input: `const r = await tools.exec_command(${
          JSON.stringify({
            cmd: turn.run,
            yield_time_ms: 30_000,
          })
        });\ntext(r.output);`,
      }
      : {
        type: "function_call",
        id: `fc_${crypto.randomUUID()}`,
        call_id: `call_${crypto.randomUUID()}`,
        status: "completed",
        ...shellCall(names, turn.run),
      };
    const id = `resp_${crypto.randomUUID()}`;
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 7 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 110,
    };
    return stream([
      { type: "response.created", response: { id } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ]);
  }
}

/** Codex names its shell tool differently by model and version. */
function shellCall(tools: string[], command: string): ShellCall {
  if (tools.includes("exec_command")) {
    const input = { cmd: command, yield_time_ms: 30_000 };
    return { name: "exec_command", arguments: JSON.stringify(input) };
  }
  if (tools.includes("shell_command")) {
    const input = { command };
    return { name: "shell_command", arguments: JSON.stringify(input) };
  }
  throw new Error(`Codex offers no shell tool this knows: ${tools}`);
}
