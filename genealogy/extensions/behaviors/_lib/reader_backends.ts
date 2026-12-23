import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { askCodex, OUT_OF_USAGE } from "./codex.ts";
import { runCommand } from "./command.ts";
import type { Context } from "./runtime.ts";

/** Who does the reading. The reader itself never needs to know. */
export const ReaderSettings = z.object({
  provider: z.enum(["claude", "codex", "t3code", "command"]).default("claude")
    .describe(
      "claude and codex can't look anything up. t3code and command are only as closed as you make them",
    ),
  model: z.string().describe(
    "Give each pass a different model if you can. Saved with every reading",
  ),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("For claude and codex"),
  agentVersion: z.string().optional().describe(
    "For claude: the Claude Code version to run",
  ),
  t3code: z.object({
    instance: z.string().describe("T3 Code provider, such as antigravity"),
    options: z.record(z.string(), z.union([z.string(), z.boolean()]))
      .default({}).describe("Model options, such as thought_level"),
    runtimeMode: z.enum([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]).default("approval-required"),
  }).optional().describe(
    "For t3code. Needs a @josh/t3code/thread called <reader>-thread with a url and token",
  ),
  command: z.array(z.string()).optional().describe(
    "For command: program and arguments. {folder}, {prompt}, {schema} and {model} are filled in. It prints the answer as JSON. Exit code 75 means out of usage",
  ),
});
export type ReaderSettings = z.infer<typeof ReaderSettings>;

export type Task = {
  /** Holds only the pictures, under names that give nothing away. */
  folder: string;
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
};
export type Answer = {
  /** The answer as JSON, or what went wrong. */
  output: string;
  /** The account ran out. Nothing is wrong with the scan. */
  outOfUsage: boolean;
};
export type Backend = {
  /** We switched off every tool that could look past the pictures. */
  sealed: boolean;
  ask: (task: Task) => Promise<Answer>;
};
export type BackendContext = Pick<
  Context,
  "runModel" | "readModelData" | "signal" | "definition"
>;

export function backendFor(
  settings: ReaderSettings,
  context: BackendContext,
): Backend {
  switch (settings.provider) {
    case "claude":
      return claude(settings, context);
    case "codex":
      return {
        sealed: true,
        ask: (task) =>
          askCodex({ ...task, ...settings, signal: context.signal }),
      };
    case "t3code":
      return t3code(settings, context);
    case "command":
      return command(settings, context);
  }
}

/** Tools that could show Claude more than the pictures, or act on anything. */
const NOT_FOR_READERS = [
  "Agent",
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterWorktree",
  "ExitWorktree",
  "Glob",
  "Grep",
  "ListAgents",
  "ListMcpResourcesTool",
  "NotebookEdit",
  "PushNotification",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "SavePlugin",
  "ScheduleWakeup",
  "SendMessage",
  "Skill",
  "TaskStop",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
  "mcp__*",
];

function claude(
  { agentVersion, model, effort }: ReaderSettings,
  context: BackendContext,
): Backend {
  if (!agentVersion) throw new Error("Set agentVersion for this reader.");
  const agent = `${context.definition.name}-agent`;
  return {
    sealed: true,
    ask: async ({ folder, prompt, schema }) => {
      const result = await context.runModel({
        modelType: "@swamp/agent-runner",
        name: agent,
        method: "run",
        arguments: {
          version: agentVersion,
          auth: "cli",
          provider: "claude",
          model,
          effort,
          workingDir: folder,
          persistSession: false,
          outputSchema: schema,
          prompt,
          providerConfig: {
            claude: {
              allowedTools: ["Read"],
              disallowedTools: NOT_FOR_READERS,
            },
          },
        },
      });
      if (!result.ok) throw new Error(result.error.message);
      const names = new Set(result.resources.map((r) => r.name));
      const saved = (await context.readModelData(agent))
        .find((d) => names.has(d.name))?.attributes;
      return {
        output: String(saved?.output),
        outOfUsage: !!saved?.capacityStop,
      };
    },
  };
}

/** Longer than any part of a file should take. */
const READING_MINUTES = 20;

/**
 * Any model T3 Code can run. Its strictest mode asks before it acts, but it
 * can't take tools away, so nothing guarantees the agent looked only at the
 * pictures. A scratch thread at least starts outside the family's files.
 */
function t3code(
  { t3code: t3, model }: ReaderSettings,
  context: BackendContext,
): Backend {
  if (!t3) throw new Error("Set t3code, with an instance, for this reader.");
  const name = `${context.definition.name}-thread`;
  const thread = (method: string, args: Record<string, unknown>) =>
    context.runModel({
      modelType: "@josh/t3code/thread",
      name,
      method,
      arguments: args,
    });
  const state = async () =>
    (await context.readModelData(name)).find((d) => d.specName === "state")
      ?.attributes;
  return {
    sealed: false,
    ask: async ({ folder, prompt, schema }) => {
      const before = (await state())?.threadId;
      const result = await thread("start", {
        prompt: `${prompt}\n\nThe folder is ${folder}.`,
        title: "Read a scan",
        scratch: true,
        rebind: true,
        modelSelection: { instanceId: t3.instance, model, options: t3.options },
        runtimeMode: t3.runtimeMode,
        outputSchema: schema,
        waitTimeoutMs: READING_MINUTES * 60_000,
        failOnQuestion: true,
      });
      const saved = await state();
      // Clear up our own thread only, never whichever one came before it.
      if (saved?.threadId && saved.threadId !== before) {
        if (!result.ok) {
          await thread("interrupt", { stop: true, reason: "Reading failed" });
        }
        await thread("organize", { action: "archive" });
      }
      if (!result.ok) {
        const { message } = result.error;
        return outcome(message);
      }
      return {
        output: saved?.output
          ? JSON.stringify(saved.output)
          : String(saved?.reply ?? ""),
        outOfUsage: false,
      };
    },
  };
}

function outcome(problem: string): Answer {
  if (!OUT_OF_USAGE.test(problem)) throw new Error(problem);
  return { output: problem, outOfUsage: true };
}

/** What a program exits with when it is worth trying again later. */
const TEMPORARY = 75;

/** Any program at all: a script for one model's API, or another agent. */
function command(
  { command: parts, model }: ReaderSettings,
  context: BackendContext,
): Backend {
  if (!parts?.length) throw new Error("Set command for this reader.");
  return {
    sealed: false,
    ask: async ({ folder, prompt, schema }) => {
      // Kept apart from the pictures, which are all the folder should hold.
      const scratch = await Deno.makeTempDir();
      try {
        const files: Record<string, string> = {
          "{folder}": folder,
          "{prompt}": join(scratch, "prompt.txt"),
          "{schema}": join(scratch, "schema.json"),
          "{model}": model,
        };
        await Deno.writeTextFile(files["{prompt}"], prompt);
        await Deno.writeTextFile(files["{schema}"], JSON.stringify(schema));
        const { code, out, err } = await runCommand(
          parts.map((part) =>
            part.replace(/\{(folder|prompt|schema|model)\}/g, (k) => files[k])
          ),
          { cwd: folder, signal: context.signal, minutes: READING_MINUTES },
        );
        if (code === 0) return { output: out, outOfUsage: false };
        const problem = `${parts[0]} exited with ${code}: ${err || out}`;
        if (code === TEMPORARY) return { output: problem, outOfUsage: true };
        return outcome(problem);
      } finally {
        await Deno.remove(scratch, { recursive: true });
      }
    },
  };
}
