import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { askAntigravity } from "./antigravity.ts";
import { askCodex, OUT_OF_USAGE } from "./codex.ts";
import { runCommand } from "./command.ts";
import type { Context, JsonRecord } from "./runtime.ts";

/** Who does the reading. The reader itself never needs to know. */
const Choice = z.object({
  provider: z.enum(["claude", "codex", "antigravity", "handout", "command"])
    .default("claude")
    .describe(
      "claude and codex can't look anything up. antigravity runs Gemini on your Google account, and a reading that looked elsewhere is thrown away. handout leaves the scan for an agent you start yourself, such as a child of your thread. command runs any program",
    ),
  model: z.string().describe(
    "Give each pass a different model if you can. Saved with every reading",
  ),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("For claude, codex and antigravity"),
  agentVersion: z.string().optional().describe(
    "For claude: the Claude Code version to run",
  ),
});
export type Choice = z.infer<typeof Choice>;

export const ReaderSettings = Choice.extend({
  fallbacks: z.array(Choice).default([]).describe(
    "Who reads instead while the first choice is out of usage, best first. One from the same company as the scan's other reading is passed over",
  ),
  startWith: z.record(z.string(), z.unknown()).default({}).describe(
    "For handout: how to start the agent, passed on to whoever does. For T3 Code, a delegate_task target",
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
  schema: JsonRecord;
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

export const nameOf = (signed: string) => signed.replace(/ \(.*\)$/, "");
export const modelOf = (signed: string) =>
  /\((.*)\)$/.exec(signed)?.[1] ?? signed;

const MAKERS = [
  ["Anthropic", /claude/i],
  ["OpenAI", /gpt|astra|codex/i],
  ["Google", /gemini/i],
] as const;

/** Models from one company tend to share mistakes, so they count as one. */
export const makerOf = (model: string): string =>
  MAKERS.find(([, names]) => names.test(model))?.[0] ?? model;

export function backendFor(
  settings: Choice & Pick<ReaderSettings, "command">,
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
    case "antigravity":
      return {
        sealed: false,
        ask: (task) =>
          askAntigravity({
            ...task,
            ...settings,
            signal: context.signal,
            minutes: READING_MINUTES,
          }),
      };
    case "handout":
      throw new Error("Someone else starts this reader's agents.");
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
  { agentVersion, model, effort }: Choice,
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

function outcome(problem: string): Answer {
  if (!OUT_OF_USAGE.test(problem)) throw new Error(problem);
  return { output: problem, outOfUsage: true };
}

/** What a program exits with when it is worth trying again later. */
const TEMPORARY = 75;

/** Any program at all: a script for one model's API, or another agent. */
function command(
  { command: parts, model }: Choice & Pick<ReaderSettings, "command">,
  context: BackendContext,
): Backend {
  if (!parts?.length) throw new Error("Set command for this reader.");
  return {
    sealed: false,
    ask: async ({ folder, prompt, schema }) => {
      // Kept apart from the pictures, which are all the folder should hold.
      const scratch = await Deno.makeTempDir();
      try {
        const promptFile = join(scratch, "prompt.txt");
        const schemaFile = join(scratch, "schema.json");
        const values = new Map([
          ["{folder}", folder],
          ["{prompt}", promptFile],
          ["{schema}", schemaFile],
          ["{model}", model],
        ]);
        await Deno.writeTextFile(promptFile, prompt);
        await Deno.writeTextFile(schemaFile, JSON.stringify(schema));
        const { code, out, err } = await runCommand(
          parts.map((part) =>
            part.replace(
              /\{(folder|prompt|schema|model)\}/g,
              (k) => values.get(k) ?? k,
            )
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
