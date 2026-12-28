import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  type Context,
  JsonObject,
  type JsonRecord,
  keepAttributes,
  now,
} from "../../../../_shared/runtime.ts";
import {
  OUT_OF_USAGE,
  ReaderResult,
} from "../../../../_shared/reader_backends.ts";

/**
 * Everything that would let Codex look past the pictures it was given: a
 * shell, connected apps, browsers, other agents. Codex refuses a name it
 * doesn't know, so a renamed feature fails loudly instead of coming back on.
 */
const OFF = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "remote_plugin",
  "enable_mcp_apps",
  "skill_mcp_dependency_install",
  "tool_suggest",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "multi_agent",
  "image_generation",
  "memories",
  "goals",
  "hooks",
];

const MAX_ERROR_TAIL_CHARS = 500;

const CodexEvent = z.object({
  type: z.string().optional(),
  message: z.string().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

function problemFromLine(line: string): string | null {
  try {
    const parsed = CodexEvent.safeParse(JSON.parse(line));
    if (!parsed.success) return null;
    const { type, message, error } = parsed.data;
    if (type === "error") return message ?? null;
    if (type === "turn.failed") return error?.message ?? null;
    return null;
  } catch {
    return null;
  }
}

/** What went wrong, from the JSONL events Codex prints one per line. */
export function problemsIn(events: string): string {
  return events.split("\n").map(problemFromLine).filter(Boolean).join("\n");
}

async function readIfPresent(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return "";
    throw error;
  }
}

/**
 * Ask Codex about the pictures in one folder with all external tools and web
 * search disabled so the reading stays blind.
 */
export async function askCodex({
  folder,
  prompt,
  schema,
  model,
  effort,
  signal,
  minutes = 20,
  binary,
}: {
  folder: string;
  prompt: string;
  schema: JsonRecord;
  model: string;
  effort: string;
  signal: AbortSignal;
  minutes?: number;
  binary?: string;
}): Promise<{ output: string; outOfUsage: boolean }> {
  const scratch = await Deno.makeTempDir();
  const cmd = binary || Deno.env.get("GENEALOGY_CODEX_BIN") || "codex";
  const timeoutSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(minutes * 60_000),
  ]);
  try {
    const schemaFile = join(scratch, "schema.json");
    const answerFile = join(scratch, "answer.json");
    await Deno.writeTextFile(schemaFile, JSON.stringify(schema));
    // swamp-quality-ignore deno-command
    const { success, stdout, stderr } = await new Deno.Command(cmd, {
      args: [
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-c",
        "approval_policy=never",
        "-c",
        'web_search="disabled"',
        "-c",
        `model_reasoning_effort=${effort}`,
        ...OFF.flatMap((feature) => ["--disable", feature]),
        "-m",
        model,
        "--output-schema",
        schemaFile,
        "-o",
        answerFile,
        prompt,
      ],
      cwd: folder,
      stdin: "null",
      signal: timeoutSignal,
    }).output();
    const output = await readIfPresent(answerFile);
    if (success && output) return { output, outOfUsage: false };
    const said = problemsIn(new TextDecoder().decode(stdout)) ||
      new TextDecoder().decode(stderr).trim().slice(-MAX_ERROR_TAIL_CHARS);
    return { output: said, outOfUsage: OUT_OF_USAGE.test(said) };
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
}

const GlobalArgs = z.object({
  binary: z.string().optional().describe(
    "Path to the codex binary (defaults to GENEALOGY_CODEX_BIN or codex on PATH)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const ReadArgs = z.object({
  folder: z.string().min(1).describe(
    "Neutral temporary folder containing only the scan images",
  ),
  prompt: z.string().min(1).describe("Blind reading instructions"),
  schema: JsonObject.describe("JSON Schema the answer must satisfy"),
  model: z.string().min(1).describe("OpenAI / Codex model identifier"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort level"),
  minutes: z.number().positive().default(20).describe(
    "Timeout in minutes for one scan part",
  ),
});

/** Behavior definition for sealed blind scan reading via OpenAI Codex CLI. */
export const behavior = {
  type: "@josh/genealogy/readers/codex",
  version: "2026.12.27.1",
  description:
    "Sealed blind scan reader powered by OpenAI Codex CLI with shell, network, web search, and external tools disabled.",
  globalArguments: GlobalArgs,
  upgrades: [
    {
      toVersion: "2026.12.27.1",
      description: "Initial version",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    reading: {
      description: "Structured result of one blind scan reading",
      schema: ReaderResult,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    read: {
      kind: "update",
      description:
        "Read one neutral scan folder with Codex in a sealed read-only session",
      arguments: ReadArgs,
      execute: async (
        args: z.infer<typeof ReadArgs>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs);
        const answer = await askCodex({
          folder: args.folder,
          prompt: args.prompt,
          schema: args.schema,
          model: args.model,
          effort: args.effort,
          signal: context.signal,
          minutes: args.minutes,
          binary: settings.binary,
        });
        return {
          dataHandles: [
            await context.writeResource("reading", "reading", {
              output: answer.output,
              outOfUsage: answer.outOfUsage,
              sealed: true,
              at: now(),
            }),
          ],
        };
      },
    },
  },
};
