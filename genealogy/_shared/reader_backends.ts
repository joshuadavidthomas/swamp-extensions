import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { runCommand } from "./command.ts";
import { type Context, JsonObject, type JsonRecord } from "./runtime.ts";

/** Common rate/usage limit phrases across AI model CLIs and APIs. */
export const OUT_OF_USAGE =
  /usage limit|rate limit|too many requests|quota|exhausted|overloaded|at capacity/i;

/** Standard request schema for Swamp reader backend behaviors. */
export const ReaderRequest = z.object({
  folder: z.string().min(1).describe(
    "Neutral temporary folder containing only the scan images",
  ),
  prompt: z.string().min(1).describe("Blind reading instructions"),
  schema: JsonObject.describe("JSON Schema the answer must satisfy"),
  model: z.string().min(1).describe("Model identifier to invoke"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort level when supported by the provider"),
  agentVersion: z.string().optional().describe(
    "Optional agent CLI version (used by claude / @swamp/agent-runner)",
  ),
  minutes: z.number().positive().default(20).describe(
    "Timeout in minutes for one scan part",
  ),
});
export type ReaderRequest = z.infer<typeof ReaderRequest>;

/** Standard result resource schema written by Swamp reader backend behaviors. */
export const ReaderResult = z.object({
  output: z.string().describe("JSON transcription answer or error message"),
  outOfUsage: z.boolean().describe(
    "True when the provider hit a rate/usage limit rather than a scan failure",
  ),
  sealed: z.boolean().describe(
    "True when every tool that could look past the scan folder was disabled",
  ),
  at: z.string(),
});
export type ReaderResult = z.infer<typeof ReaderResult>;

/** Who does the reading. The reader itself never needs to know which vendor it is. */
const Choice = z.object({
  provider: z.enum([
    "behavior",
    "command",
    "handout",
    "claude",
    "codex",
    "antigravity",
  ])
    .default("command")
    .describe(
      "behavior invokes any Swamp reader behavior; command runs any CLI; handout leaves scans for an external agent; claude, codex and antigravity are shorthands for @josh/genealogy/readers",
    ),
  model: z.string().describe(
    "Give each pass a different model if you can. Saved with every reading",
  ),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort passed to behavior or built-in reader"),
  agentVersion: z.string().optional().describe(
    "For claude (@josh/genealogy/reader-claude): the Claude Code version to run",
  ),
  modelType: z.string().optional().describe(
    "For behavior: Swamp behavior type implementing the read contract",
  ),
  behaviorName: z.string().optional().describe(
    "For behavior: instance name (defaults to <reader>-backend)",
  ),
  method: z.string().default("read").describe(
    "For behavior: method name to invoke (defaults to read)",
  ),
  extraArgs: JsonObject.default({}).describe(
    "For behavior: extra arguments merged into the method call",
  ),
  command: z.array(z.string()).optional().describe(
    "For command: program and arguments. {folder}, {prompt}, {schema} and {model} are filled in. Prints JSON. Exit code 75 means out of usage",
  ),
  sealed: z.boolean().default(false).describe(
    "For command: set true only if your command disables all network and outside-folder tools",
  ),
});
export type Choice = z.infer<typeof Choice>;

export const ReaderSettings = Choice.extend({
  fallbacks: z.array(Choice).default([]).describe(
    "Who reads instead while the first choice is out of usage, best first. One from the same company as the scan's other reading is passed over",
  ),
  startWith: z.record(z.string(), z.unknown()).default({}).describe(
    "For handout: how to start the agent, passed on to whoever does",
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
  /** True when the backend proved every outside-folder/network tool was off. */
  sealed?: boolean;
};
export type Backend = {
  /** Default sealed flag; individual answers may override when dynamic. */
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
  ["OpenAI", /gpt|astra|codex|o[134]\b/i],
  ["Google", /gemini/i],
] as const;

/** Models from one company tend to share mistakes, so they count as one. */
export const makerOf = (model: string): string =>
  MAKERS.find(([, names]) => names.test(model))?.[0] ?? model;

const BUILTIN_READER_TYPES: Record<
  "claude" | "codex" | "antigravity",
  { modelType: string; sealed: boolean }
> = {
  claude: { modelType: "@josh/genealogy/reader-claude", sealed: true },
  codex: { modelType: "@josh/genealogy/reader-codex", sealed: true },
  antigravity: {
    modelType: "@josh/genealogy/reader-antigravity",
    sealed: false,
  },
};

/** Resolve a reader choice into an executable backend. */
export function backendFor(
  settings: Choice,
  context: BackendContext,
): Backend {
  switch (settings.provider) {
    case "behavior": {
      if (!settings.modelType) {
        throw new Error("Set modelType for a behavior reader.");
      }
      return behaviorBackend({
        modelType: settings.modelType,
        behaviorName: settings.behaviorName ??
          `${context.definition.name}-backend`,
        method: settings.method,
        model: settings.model,
        effort: settings.effort,
        agentVersion: settings.agentVersion,
        extraArgs: settings.extraArgs,
        defaultSealed: settings.sealed,
      }, context);
    }
    case "claude":
    case "codex":
    case "antigravity": {
      const target = BUILTIN_READER_TYPES[settings.provider];
      return behaviorBackend({
        modelType: target.modelType,
        behaviorName: settings.behaviorName ??
          `${context.definition.name}-${settings.provider}`,
        method: "read",
        model: settings.model,
        effort: settings.effort,
        agentVersion: settings.agentVersion,
        extraArgs: settings.extraArgs,
        defaultSealed: target.sealed,
        installHint:
          `Pull @josh/genealogy/readers to use provider "${settings.provider}", or switch to provider "command" / "behavior".`,
      }, context);
    }
    case "handout":
      throw new Error("Someone else starts this reader's agents.");
    case "command":
      return commandBackend(settings, context);
  }
}

/** Longer than any part of a file should take. */
export const READING_MINUTES = 20;

function behaviorBackend(
  config: {
    modelType: string;
    behaviorName: string;
    method: string;
    model: string;
    effort: Choice["effort"];
    agentVersion?: string;
    extraArgs: JsonRecord;
    defaultSealed: boolean;
    installHint?: string;
  },
  context: BackendContext,
): Backend {
  return {
    sealed: config.defaultSealed,
    ask: async ({ folder, prompt, schema }) => {
      const args: JsonRecord = {
        ...config.extraArgs,
        folder,
        prompt,
        schema,
        model: config.model,
        effort: config.effort,
        minutes: READING_MINUTES,
      };
      if (config.agentVersion) args.agentVersion = config.agentVersion;
      const result = await context.runModel({
        modelType: config.modelType,
        name: config.behaviorName,
        method: config.method,
        arguments: args,
      });
      if (!result.ok) {
        const message = result.error.message;
        if (
          config.installHint &&
          /not found|unknown model|unknown behavior/i.test(message)
        ) {
          throw new Error(`${message}. ${config.installHint}`);
        }
        throw new Error(message);
      }
      const names = new Set(result.resources.map((r) => r.name));
      const saved = (await context.readModelData(config.behaviorName))
        .find((d) => names.has(d.name))?.attributes;
      if (!saved) {
        throw new Error(
          `${config.modelType} ${config.method} saved no reading result.`,
        );
      }
      const parsed = ReaderResult.safeParse(saved);
      if (parsed.success) {
        return {
          output: parsed.data.output,
          outOfUsage: parsed.data.outOfUsage,
          sealed: parsed.data.sealed,
        };
      }
      return {
        output: String(saved.output ?? ""),
        outOfUsage: Boolean(saved.outOfUsage ?? saved.capacityStop),
        sealed: z.boolean().safeParse(saved.sealed).success
          ? Boolean(saved.sealed)
          : config.defaultSealed,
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
function commandBackend(
  { command: parts, model, sealed }: Choice,
  context: BackendContext,
): Backend {
  if (!parts?.length) throw new Error("Set command for this reader.");
  return {
    sealed,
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
        if (code === 0) return { output: out, outOfUsage: false, sealed };
        const problem = `${parts[0]} exited with ${code}: ${err || out}`;
        if (code === TEMPORARY) {
          return { output: problem, outOfUsage: true, sealed };
        }
        return outcome(problem);
      } finally {
        await Deno.remove(scratch, { recursive: true });
      }
    },
  };
}
