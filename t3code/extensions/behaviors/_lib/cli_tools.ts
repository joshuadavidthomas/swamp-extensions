// SPDX-License-Identifier: MIT
/** Translates T3 Code tool calls into local `t3` commands. @module */
import { z } from "npm:zod@4";
import {
  assertSuccess,
  type CliCommand,
  type CliOptions,
  type CliResult,
  execute,
  parseOutput,
  parseWaitOutput,
} from "./cli.ts";
import { pause } from "./deadline.ts";
import { T3CodeError, T3TransportError } from "./errors.ts";
import {
  JsonObject,
  type JsonRecord,
  type ModelSelection,
  ModelSelectionSchema,
  TERMINAL_STATUSES,
  ThreadShow,
  type WorkspaceStrategy,
  WorkspaceStrategySchema,
} from "./schemas.ts";

/** Tool arguments the command line can express; each tool takes a few. */
const CliArgsSchema = z.looseObject({
  action: z.string().optional(),
  before: z.string().optional(),
  channel: z.string().optional(),
  cursor: z.number().optional(),
  environmentId: z.string().optional(),
  force: z.boolean().optional(),
  generateTitle: z.boolean().optional(),
  idempotencyKey: z.string().optional(),
  input: z.unknown().optional(),
  key: z.string().optional(),
  kind: z.string().optional(),
  limit: z.number().optional(),
  maxCharsPerItem: z.number().optional(),
  message: z.string().optional(),
  mode: z.string().optional(),
  modelSelection: ModelSelectionSchema.optional(),
  outputSchema: JsonObject.optional(),
  projectId: z.string().optional(),
  reason: z.string().optional(),
  runId: z.string().nullish(),
  runLimit: z.number().optional(),
  signalId: z.string().optional(),
  status: z.string().optional(),
  subject: z.string().optional(),
  tag: z.string().optional(),
  themeId: z.string().optional(),
  threadId: z.string().optional(),
  timeoutMs: z.number().optional(),
  title: z.string().optional(),
  value: z.unknown().optional(),
  view: z.string().optional(),
  wait: z.string().optional(),
  workflow: z.string().optional(),
  workspaceRoot: z.string().optional(),
  workspaceStrategy: WorkspaceStrategySchema.optional(),
});
type Args = z.output<typeof CliArgsSchema>;
type FlagValue = string | number | boolean | undefined;

/** How one tool call maps onto the command line. */
interface Translation extends CliCommand {
  parse?: (result: CliResult) => unknown;
}

const POLL_INTERVAL_MS = 2_000;
const SHOW_MESSAGES = 50;

function flags(values: Record<string, FlagValue>): string[] {
  return Object.entries(values).flatMap(([name, value]) => {
    if (value === undefined || value === false) return [];
    return value === true ? [`--${name}`] : [`--${name}=${value}`];
  });
}

function text(value: string | number | null | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

/** Refuse arguments the command line cannot express instead of dropping them. */
function allowOnly<A extends object>(
  tool: string,
  args: A,
  allowed: string[],
): void {
  const refused = Object.entries(args)
    .filter(([name, value]) => value !== undefined && !allowed.includes(name))
    .map(([name]) => name);
  if (refused.length) {
    throw new T3CodeError(
      `The local t3 command cannot apply ${
        refused.join(", ")
      } to ${tool}. Set url and token to use MCP.`,
    );
  }
}

function modelFlags(selection?: ModelSelection): string[] {
  if (!selection) return [];
  const { instanceId, model, options = {} } = selection;
  return [
    ...flags({ provider: instanceId, model }),
    ...Object.entries(options).map(([id, value]) => `--option=${id}=${value}`),
  ];
}

function worktreeFlags(strategy?: WorkspaceStrategy): string[] {
  if (!strategy) return [];
  if (strategy.type === "root" && strategy.branch === undefined) return [];
  allowOnly("t3_thread_launch", strategy, ["type", "baseRef", "branch"]);
  if (strategy.type !== "worktree" || !strategy.baseRef) {
    throw new T3CodeError(
      "The local t3 command needs workspaceStrategy type worktree with a baseRef, or type root without a branch.",
    );
  }
  return flags({
    worktree: text(strategy.baseRef),
    branch: text(strategy.branch),
  });
}

function launch(args: Args): Translation {
  allowOnly("t3_thread_launch", args, [
    "projectId",
    "title",
    "generateTitle",
    "modelSelection",
    "workspaceStrategy",
    "message",
    "outputSchema",
  ]);
  if (!args.projectId) {
    throw new T3CodeError(
      "Set projectId to a project id or folder to start a thread with the local t3 command.",
    );
  }
  return {
    command: ["thread", "start", "--json"],
    flags: [
      ...flags({
        title: text(args.title),
        "generate-title": args.generateTitle === true,
      }),
      ...modelFlags(args.modelSelection),
      ...worktreeFlags(args.workspaceStrategy),
    ],
    positional: [String(args.projectId), "-"],
    stdin: text(args.message),
  };
}

function send(args: Args): Translation {
  const { mode, ...rest } = args;
  allowOnly("t3_thread_send", rest, ["threadId", "message", "outputSchema"]);
  if (mode !== undefined && mode !== "queue") {
    throw new T3CodeError(
      `The local t3 command always queues messages; it cannot use mode ${mode}.`,
    );
  }
  return {
    command: ["thread", "send", "--json"],
    positional: [String(args.threadId), "-"],
    stdin: text(args.message),
  };
}

function list(args: Args): Translation {
  allowOnly("t3_thread_list", args, ["projectId", "limit", "cursor"]);
  const cursor = Math.max(0, Number(args.cursor ?? 0));
  const limit = args.limit === undefined ? Infinity : Number(args.limit);
  return {
    command: ["thread", "list", "--json"],
    flags: flags({ project: text(args.projectId) }),
    parse: (result) => {
      const threads = parseOutput("t3 thread list", result) as unknown[];
      const end = cursor + limit;
      return {
        threads: threads.slice(cursor, end),
        nextCursor: end < threads.length ? end : null,
        total: threads.length,
      };
    },
  };
}

/** Present `thread show` output the way `t3_thread_read` does. */
function readResult(result: CliResult) {
  const shown = ThreadShow.parse(parseOutput("t3 thread show", result));
  const { thread, messages, error } = shown;
  const items = messages.map(({ role, runId, text }, position) => ({
    type: role === "assistant" ? "assistant_message" : "user_message",
    position,
    itemId: `message-${position}`,
    runId,
    text,
    textTruncated: false,
  }));
  const failure = {
    type: "error",
    position: items.length,
    itemId: "error",
    runId: thread.latestRunId,
    text: error ?? null,
    textTruncated: false,
  };
  return {
    thread,
    items: error ? [...items, failure] : items,
    hasMore: thread.itemCount > messages.length,
    earlierPosition: null,
  };
}

function read(args: Args): Translation {
  const { view, runLimit: _runs, maxCharsPerItem: _chars, ...rest } = args;
  allowOnly("t3_thread_read", rest, ["threadId", "limit"]);
  if (view !== undefined && view !== "messages") {
    throw new T3CodeError(
      `The local t3 command cannot read view ${view}. Connect over MCP to read activity.`,
    );
  }
  return {
    command: ["thread", "show", "--json"],
    flags: flags({ messages: Number(args.limit ?? SHOW_MESSAGES) }),
    positional: [String(args.threadId)],
    parse: readResult,
  };
}

function configure(args: Args): Translation {
  allowOnly("t3_thread_configure", args, ["threadId", "modelSelection"]);
  return {
    command: ["thread", "configure", "--json"],
    flags: modelFlags(args.modelSelection),
    positional: [String(args.threadId)],
    parse: (result) => ({
      threadId: args.threadId,
      modelSelection: parseOutput("t3 thread configure", result),
    }),
  };
}

interface SignalDelivery {
  delivery: "buffered" | "delivered";
  alreadyDelivered?: boolean;
}

function signalResult({ stdout }: CliResult): SignalDelivery {
  const result: SignalDelivery = {
    delivery: stdout.includes("Kept until") ? "buffered" : "delivered",
  };
  if (stdout.includes("Already delivered")) result.alreadyDelivered = true;
  return result;
}

/** Wrap a command that prints a bare array under the key the tool uses. */
function listing(
  key: string,
  subcommand: string[],
  values: Record<string, FlagValue> = {},
  positional: string[] = [],
): Translation {
  const label = `t3 workflow ${subcommand.join(" ")}`;
  return {
    command: ["workflow", ...subcommand, "--json"],
    flags: flags(values),
    positional,
    parse: (result) => ({
      [key]: parseOutput(label, result),
      more: result.stderr.includes("More runs follow"),
    }),
  };
}

type Translator = (args: Args) => Translation;

const workflowActions = new Map<string, Translator>([
  ["start", ({ workflow, input, idempotencyKey }) => ({
    command: ["workflow", "start", "--json"],
    flags: flags({
      input: JSON.stringify(input ?? {}),
      key: text(idempotencyKey),
    }),
    positional: [String(workflow)],
  })],
  [
    "list",
    ({ status, tag, subject, limit, before }) =>
      listing("runs", ["list"], {
        status: text(status),
        tag: text(tag),
        subject: text(subject),
        limit: text(limit),
        before: text(before),
      }),
  ],
  ["read", ({ runId }) => ({
    command: ["workflow", "show", "--json"],
    positional: [String(runId)],
  })],
  [
    "questions",
    ({ kind }) => listing("questions", ["questions"], { kind: text(kind) }),
  ],
  ["hooks", () => listing("hooks", ["hooks"])],
  [
    "store",
    ({ key }) =>
      listing("entries", ["store", "list"], {}, key ? [String(key)] : []),
  ],
  ["store_set", ({ key, value }) => ({
    command: ["workflow", "store", "set"],
    positional: [String(key), JSON.stringify(value)],
    parse: () => ({}),
  })],
  ["store_delete", ({ key }) => ({
    command: ["workflow", "store", "delete"],
    positional: [String(key)],
    parse: () => ({}),
  })],
  ["signal", ({ value, runId, wait, workflow, channel, signalId }) => ({
    command: ["workflow", "signal"],
    flags: flags({
      run: text(runId),
      wait: text(wait),
      workflow: text(workflow),
      channel: text(channel),
      id: text(signalId),
    }),
    positional: [JSON.stringify(value)],
    parse: signalResult,
  })],
  ["withdraw", ({ runId, wait, reason }) => ({
    command: ["workflow", "withdraw", "--json"],
    flags: flags({ run: text(runId), wait: text(wait), reason: text(reason) }),
    parse: (result) => ({
      ...parseOutput("t3 workflow withdraw", result) as object,
      withdrawal: result.stderr.includes("no open question")
        ? "not_open"
        : "withdrawn",
    }),
  })],
  ["resume", ({ runId }) => ({
    command: ["workflow", "resume", "--json"],
    positional: [String(runId)],
  })],
  ["cancel", ({ runId, reason }) => ({
    command: ["workflow", "cancel", "--json"],
    flags: flags({ reason: text(reason) }),
    positional: [String(runId)],
  })],
]);

/** Read what a command without JSON output said it did. */
function parseText(
  label: string,
  { stdout }: CliResult,
  pattern: RegExp,
): string[] {
  const match = pattern.exec(stdout);
  if (match) return match.slice(1);
  throw new T3TransportError(
    `${label} succeeded, but its output was not recognized. Check T3 Code before repeating it.`,
  );
}

function createProject(args: Args): Translation {
  allowOnly("t3_project_create", args, ["title", "workspaceRoot"]);
  if (!args.workspaceRoot) {
    throw new T3CodeError(
      "The local t3 command needs workspaceRoot to add a project. Use MCP to create one from a title.",
    );
  }
  return {
    command: ["project", "add"],
    flags: flags({ title: text(args.title) }),
    positional: [String(args.workspaceRoot)],
    parse: (result) => {
      const [id, title, workspaceRoot] = parseText(
        "t3 project add",
        result,
        /^(?:Added|Unarchived) project (\S+) \((.*)\) at (.*?)\.(?: It (?:now )?also covers .*)?$/m,
      );
      return { id, title, workspaceRoot };
    },
  };
}

function updateProject(args: Args): Translation {
  allowOnly("t3_project_update", args, ["projectId", "title"]);
  if (!args.title) {
    throw new T3CodeError(
      "The local t3 command can only rename a project. Set title.",
    );
  }
  const title = String(args.title);
  return {
    command: ["project", "rename"],
    positional: [String(args.projectId), title],
    parse: (result) => {
      const [id] = parseText(
        "t3 project rename",
        result,
        /^(?:Renamed project|Project) (\S+) (?:to|is already named) /m,
      );
      return { id, title };
    },
  };
}

function deleteProject(args: Args): Translation {
  allowOnly("t3_project_delete", args, ["projectId", "force"]);
  return {
    command: ["project", "remove"],
    flags: flags({ force: args.force === true }),
    positional: [String(args.projectId)],
    parse: (result) => {
      const [id, title] = parseText(
        "t3 project remove",
        result,
        /^Removed project (\S+) \((.*)\)\.$/m,
      );
      return { id, title };
    },
  };
}

function unlinkEnvironment({ environmentId }: Args): Translation {
  return {
    command: ["environment", "unlink"],
    positional: [String(environmentId)],
    parse: (result) => {
      const [said] = parseText(
        "t3 environment unlink",
        result,
        /^(No linked environment |Forgot \S+ and ended|Forgot \S+\. It did not)/m,
      );
      return {
        environmentId,
        removed: said.startsWith("Forgot"),
        endedThere: said.endsWith("and ended"),
      };
    },
  };
}

function setTheme(args: Args): Translation {
  allowOnly("t3_theme_set", args, ["themeId"]);
  if (!args.themeId) throw new T3CodeError("Set themeId to choose a theme.");
  return {
    command: ["theme", "set"],
    positional: [String(args.themeId)],
    parse: () => ({ themeId: args.themeId, published: false }),
  };
}

const translations = new Map<string, Translator>([
  ["t3_thread_launch", launch],
  ["t3_thread_send", send],
  ["t3_thread_list", list],
  ["t3_thread_read", read],
  ["t3_thread_configure", configure],
  ["t3_project_create", createProject],
  ["t3_project_update", updateProject],
  ["t3_project_delete", deleteProject],
  ["t3_environment_links", () => ({
    command: ["environment", "list", "--json"],
    parse: (result) => ({
      links: parseOutput("t3 environment list", result),
    }),
  })],
  ["t3_environment_unlink", unlinkEnvironment],
  ["t3_theme_set", setTheme],
  ["t3_workflow", ({ action, ...args }) => {
    const translate = workflowActions.get(String(action));
    if (!translate) {
      throw new T3CodeError(
        `The local t3 command has no workflow action ${String(action)}.`,
      );
    }
    return translate(args);
  }],
]);

/** Write a JSON Schema to a temporary file for the length of one command. */
async function withSchemaFile<T>(
  schema: JsonRecord | undefined,
  run: (flags: string[]) => Promise<T>,
): Promise<T> {
  if (schema === undefined) return await run([]);
  const path = await Deno.makeTempFile({ prefix: "t3code-", suffix: ".json" });
  try {
    await Deno.writeTextFile(path, JSON.stringify(schema));
    return await run([`--output-schema=${path}`]);
  } finally {
    await Deno.remove(path);
  }
}

/** A tool call's arguments and the command that stands in for it. */
interface PreparedCall {
  args: Args;
  command: Translation;
}

/** Tool backend that drives the `t3` command on this machine. */
export class CliBackend {
  readonly kind = "cli";

  constructor(private readonly options: CliOptions) {}

  /** Run the command equivalent to a tool call. */
  async callTool(tool: string, rawArgs: JsonRecord): Promise<unknown> {
    if (tool === "t3_thread_wait") {
      return await this.#poll(CliArgsSchema.parse(rawArgs));
    }
    const { args, command } = this.#translate(tool, rawArgs);
    const label = `t3 ${command.command.slice(0, 2).join(" ")}`;
    const result = await this.#execute(command, args.outputSchema);
    assertSuccess(label, result);
    return command.parse?.(result) ?? parseOutput(label, result);
  }

  /** Start or message a thread and block until its run settles. */
  async callAndWait(
    tool: string,
    rawArgs: JsonRecord,
    timeoutMs: number,
  ): Promise<unknown> {
    const { args, command } = this.#translate(tool, rawArgs);
    const result = await this.#execute({
      ...command,
      flags: ["--wait", ...command.flags ?? []],
      timeoutMs,
    }, args.outputSchema);
    return parseWaitOutput(tool, String(args.threadId ?? "(new)"), result);
  }

  /** Nothing is held open between commands. */
  close(): Promise<void> {
    return Promise.resolve();
  }

  #translate(
    tool: string,
    rawArgs: JsonRecord,
  ): PreparedCall {
    const translate = translations.get(tool);
    if (!translate) {
      throw new T3CodeError(
        `The local t3 command has no equivalent of ${tool}. Set url and token to use MCP.`,
      );
    }
    const args = CliArgsSchema.parse(rawArgs);
    return { args, command: translate(args) };
  }

  #execute(
    command: CliCommand,
    outputSchema: JsonRecord | undefined,
  ): Promise<CliResult> {
    return withSchemaFile(
      outputSchema,
      (schemaFlags) =>
        execute(this.options, {
          ...command,
          flags: [...command.flags ?? [], ...schemaFlags],
        }),
    );
  }

  /** Stand in for `t3_thread_wait`, which the command line does not offer. */
  async #poll(args: Args): Promise<unknown> {
    const { timeoutMs, ...rest } = args;
    allowOnly("t3_thread_wait", rest, ["threadId", "runId"]);
    const { threadId, runId } = args;
    await pause(
      Math.min(Number(timeoutMs), POLL_INTERVAL_MS),
      this.options.signal,
    );
    const shown = await this.callTool("t3_thread_read", {
      threadId,
      limit: 1,
    }) as Pick<ThreadShow, "thread">;
    const { latestRunId, status } = shown.thread;
    if (runId && latestRunId !== runId) {
      throw new T3CodeError(
        `Thread ${threadId} started run ${latestRunId} after ${runId}. Use MCP to wait for a specific run.`,
      );
    }
    return {
      threadId,
      runId: latestRunId,
      status,
      timedOut: !TERMINAL_STATUSES.has(status),
    };
  }
}
