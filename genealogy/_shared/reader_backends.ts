import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { runCommand } from "./command.ts";
import { type Context, JsonObject, type JsonRecord, slug } from "./runtime.ts";

/** Common rate/usage limit phrases across AI model CLIs and APIs. */
export const OUT_OF_USAGE =
  /usage limit|rate limit|too many requests|quota|exhausted|overloaded|at capacity/i;

/**
 * Standard reader trait input schema. Any Swamp behavior implementing a
 * `read` method taking these fields and writing a `reading` resource
 * (`ReaderResult`) can plug into `@josh/genealogy/reader` via
 * `provider: "behavior"`.
 */
export const ReaderRequest = z.object({
  folder: z.string().min(1).describe(
    "Neutral temporary folder containing only the scan images",
  ),
  prompt: z.string().min(1).describe("Blind reading instructions"),
  schema: JsonObject.describe("JSON Schema the answer must satisfy"),
  model: z.string().min(1).describe("Model identifier to invoke"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort level when supported by the provider"),
  minutes: z.number().positive().default(20).describe(
    "Timeout in minutes for one scan part",
  ),
});
export type ReaderRequest = z.infer<typeof ReaderRequest>;

/** Standard reader trait output resource schema (`reading`). */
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

/** Who does the reading. Vendor-agnostic: behavior trait, CLI command, or handout. */
const Choice = z.object({
  provider: z.enum(["behavior", "command", "handout"])
    .default("behavior")
    .describe(
      "behavior invokes any Swamp behavior implementing the read contract (e.g. @josh/genealogy/readers/claude, codex, antigravity, or a custom reader); command runs any CLI; handout leaves scans for an external agent",
    ),
  model: z.string().describe(
    "Give each pass a different model if you can. Saved with every reading",
  ),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort passed to a behavior reader"),
  modelType: z.string().optional().describe(
    "For behavior: Swamp behavior type implementing the read contract (e.g. @josh/genealogy/readers/codex)",
  ),
  behaviorName: z.string().optional().describe(
    "For behavior: instance name (defaults to <reader>-backend)",
  ),
  method: z.string().default("read").describe(
    "For behavior: method name to invoke (defaults to read)",
  ),
  extraArgs: JsonObject.default({}).describe(
    "For behavior: extra arguments merged into the method call (e.g. agentVersion)",
  ),
  command: z.array(z.string()).optional().describe(
    "For command: program and arguments. {folder}, {prompt}, {schema} and {model} are filled in. Prints JSON. Exit code 75 means out of usage",
  ),
  sealed: z.boolean().default(false).describe(
    "Default sealed flag for command or behavior readers that omit sealed on their result",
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

const LEGACY_PROVIDERS = new Map<
  string,
  { modelType: string; sealed: boolean }
>([
  ["claude", { modelType: "@josh/genealogy/readers/claude", sealed: true }],
  ["codex", { modelType: "@josh/genealogy/readers/codex", sealed: true }],
  [
    "antigravity",
    { modelType: "@josh/genealogy/readers/antigravity", sealed: false },
  ],
]);

function migrateChoice(raw: JsonRecord): JsonRecord {
  const provider = z.string().safeParse(raw.provider);
  const legacy = provider.success ? LEGACY_PROVIDERS.get(provider.data) : null;
  if (!legacy) return raw;
  const { agentVersion, ...rest } = raw;
  const existingExtra = JsonObject.safeParse(rest.extraArgs);
  const extraArgs: JsonRecord = existingExtra.success
    ? { ...existingExtra.data }
    : {};
  const parsedVersion = z.string().min(1).safeParse(agentVersion);
  if (parsedVersion.success && extraArgs.agentVersion === undefined) {
    extraArgs.agentVersion = parsedVersion.data;
  }
  const migrated: JsonRecord = {
    ...rest,
    provider: "behavior",
    modelType: legacy.modelType,
    sealed: legacy.sealed,
  };
  if (Object.keys(extraArgs).length > 0) migrated.extraArgs = extraArgs;
  return migrated;
}

/** Migrate legacy claude/codex/antigravity reader definitions to provider: "behavior". */
export function upgradeReaderAttributes(attrs: JsonRecord): JsonRecord {
  const parsed = JsonObject.safeParse(attrs);
  if (!parsed.success) return { ...attrs };
  const top = migrateChoice(parsed.data);
  if (Array.isArray(top.fallbacks)) {
    top.fallbacks = top.fallbacks.map((fb) => {
      const entry = JsonObject.safeParse(fb);
      return entry.success ? migrateChoice(entry.data) : fb;
    });
  }
  return top;
}

/** Stable key for one configured choice, even if two choices share a model name. */
export function choiceKey(choice: Choice, index: number): string {
  return `${index}:${choice.provider}:${choice.modelType ?? ""}:${
    choice.behaviorName ?? ""
  }:${choice.model}`;
}

/** Short deterministic FNV-1a hex hash for collision-free Swamp names. */
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

/** Reserve 6 chars for downstream suffixes such as claude's `-agent` (64-char Swamp limit). */
const MAX_BACKEND_NAME = 58;

/**
 * Deterministic Swamp definition name for a behavior-backed reader choice.
 * Hashes both raw `readerName` and `modelType` so distinct readers (e.g.
 * `reader-a` vs `reader_a`) and primary/fallback providers never collide,
 * stays <= 58 chars so downstream `-agent` names fit within Swamp's 64-char
 * limit, and adds a slot suffix when `atOnce > 1` so parallel reads do not
 * contend on one instance lock.
 */
export function defaultBackendName(
  readerName: string,
  modelType: string,
  slot = 0,
): string {
  const tail = slug(modelType.split("/").at(-1) || "backend").slice(0, 14) ||
    "backend";
  const hash = shortHash(`${readerName}\0${modelType}`);
  const suffix = `-${tail}-${hash}${slot > 0 ? `-s${slot + 1}` : ""}`;
  const prefix = slug(readerName).slice(
    0,
    Math.max(1, MAX_BACKEND_NAME - suffix.length),
  );
  return `${prefix}${suffix}`;
}

/** Resolve a reader choice into an executable backend. */
export function backendFor(
  settings: Choice,
  context: BackendContext,
  slot = 0,
): Backend {
  switch (settings.provider) {
    case "behavior": {
      if (!settings.modelType) {
        throw new Error(
          "Set modelType for a behavior reader (e.g. @josh/genealogy/readers/codex).",
        );
      }
      return behaviorBackend({
        modelType: settings.modelType,
        // Keep an explicit behaviorName verbatim so pre-configured globalArguments
        // are never bypassed by a synthesized slot definition.
        behaviorName: settings.behaviorName ??
          defaultBackendName(
            context.definition.name,
            settings.modelType,
            slot,
          ),
        method: settings.method,
        model: settings.model,
        effort: settings.effort,
        extraArgs: settings.extraArgs,
        defaultSealed: settings.sealed,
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

/**
 * Serialize `runModel` + `readModelData` per backend definition name so
 * concurrent slots sharing an explicit `behaviorName` cannot overwrite each
 * other's `reading` resource before reading it back.
 */
const behaviorLocks = new Map<string, Promise<void>>();

async function withBehaviorLock<T>(
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const prev = behaviorLocks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  behaviorLocks.set(name, tail);
  await prev;
  try {
    return await work();
  } finally {
    release();
    if (behaviorLocks.get(name) === tail) behaviorLocks.delete(name);
  }
}

function behaviorBackend(
  config: {
    modelType: string;
    behaviorName: string;
    method: string;
    model: string;
    effort: Choice["effort"];
    extraArgs: JsonRecord;
    defaultSealed: boolean;
  },
  context: BackendContext,
): Backend {
  return {
    sealed: config.defaultSealed,
    ask: ({ folder, prompt, schema }) =>
      withBehaviorLock(config.behaviorName, async () => {
        const args: JsonRecord = {
          ...config.extraArgs,
          folder,
          prompt,
          schema,
          model: config.model,
          effort: config.effort,
          minutes: READING_MINUTES,
        };
        const result = await context.runModel({
          modelType: config.modelType,
          name: config.behaviorName,
          method: config.method,
          arguments: args,
        });
        if (!result.ok) throw new Error(result.error.message);
        const names = new Set(result.resources.map((r) => r.name));
        const saved = (await context.readModelData(config.behaviorName))
          .find((d) => d.specName === "reading" && names.has(d.name))
          ?.attributes;
        if (!saved) {
          throw new Error(
            `${config.modelType} ${config.method} saved no reading resource.`,
          );
        }
        const parsed = ReaderResult.safeParse(saved);
        if (!parsed.success) {
          throw new Error(
            `${config.modelType} ${config.method} saved an invalid reading resource: ${parsed.error.message}`,
          );
        }
        return {
          output: parsed.data.output,
          outOfUsage: parsed.data.outOfUsage,
          sealed: parsed.data.sealed,
        };
      }),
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
