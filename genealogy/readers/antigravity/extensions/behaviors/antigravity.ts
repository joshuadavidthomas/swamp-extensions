import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { runCommand } from "../../../../_shared/command.ts";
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
 * Antigravity obeys these deny rules unattended. It has no deny rule for web
 * search or outside-folder reads, so `straying` rejects any run that strayed.
 */
const DENY = [
  "command(*)",
  "mcp(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "write_file(*)",
];
const LOOKING = ["read_file", "view_file", "list_dir", "find_by_name"];
const MAX_ERROR_TAIL_CHARS = 500;

const Event = z.object({
  event: z.string().optional(),
  result: z.object({
    status: z.string().optional(),
    error: z.unknown().optional(),
    structured_output: z.unknown().optional(),
  }).optional(),
  step_update: z.object({
    step_type: z.string().optional(),
    tool_name: z.string().optional(),
    state: z.string().optional(),
    tool_info: z.object({ parameters: JsonObject.optional() }).optional(),
  }).optional(),
});
type Event = z.infer<typeof Event>;

function eventsIn(printed: string): Event[] {
  return printed.split("\n").flatMap((line) => {
    try {
      const parsed = Event.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

// A Mac's temporary folder goes by two names, with and without /private.
const plain = (path: string) =>
  path.replace(/^\/private(?=\/|$)/, "").replace(/\/+$/, "");

function isOutsideFolder(value: string, root: string): boolean {
  if (value.split(/[\\/]/).includes("..")) return true;
  if (value === "~" || value.startsWith("~/")) return true;
  if (!value.startsWith("/")) return false;
  const normalized = plain(value);
  return normalized !== root && !normalized.startsWith(`${root}/`);
}

/** The first thing the agent did besides looking in its folder, if anything. */
export function straying(events: Event[], folder: string): string | null {
  const root = plain(folder);
  for (const { step_update: step } of events) {
    if (step?.step_type !== "tool") continue;
    const tool = step.tool_name ?? "a tool without a name";
    if (!LOOKING.includes(tool)) return tool;
    const values = Object.values(step.tool_info?.parameters ?? {})
      .flatMap((v) => {
        const text = z.string().safeParse(v);
        return text.success ? [text.data] : [];
      });
    const outside = values.find((value) => isOutsideFolder(value, root));
    if (outside) return `${tool} ${outside}`;
  }
  return null;
}

/** Locate `agy` via explicit binary, GENEALOGY_AGY_BIN, or PATH. */
async function findAntigravity(binary?: string): Promise<string> {
  const explicit = binary || Deno.env.get("GENEALOGY_AGY_BIN");
  if (explicit) return explicit;
  const isFile = (path: string) =>
    Deno.stat(path).then((s) => s.isFile, () => false);
  for (const folder of (Deno.env.get("PATH") ?? "").split(":")) {
    if (!folder) continue;
    const candidate = join(folder, "agy");
    if (await isFile(candidate)) return candidate;
  }
  throw new Error(
    "Install Antigravity's `agy` CLI on PATH or set GENEALOGY_AGY_BIN / binary.",
  );
}

/** Its own error may not say why it stopped, but its usage report does. */
async function isEmpty(command: string[], signal: AbortSignal) {
  const { out } = await runCommand([...command, "usage"], {
    signal,
    minutes: 1,
  });
  return /^Gemini Models\t.*\t0%/m.test(out);
}

/**
 * Ask Gemini about the pictures in one folder via Google's Antigravity CLI,
 * rejecting any run whose tool trace leaves the scan folder.
 */
export async function askAntigravity(
  { folder, prompt, schema, model, effort, signal, minutes, binary }: {
    folder: string;
    prompt: string;
    schema: JsonRecord;
    model: string;
    effort: string;
    signal: AbortSignal;
    minutes: number;
    binary?: string;
  },
  program?: string[],
): Promise<{ output: string; outOfUsage: boolean }> {
  const command = program ?? [await findAntigravity(binary)];
  const { out, err } = await runCommand([
    ...command,
    "--settings",
    JSON.stringify({ permissions: { deny: DENY } }),
    "--sandbox",
    "--no-server",
    "--disable-slash-commands",
    "--model",
    model,
    "--effort",
    effort,
    "--json-schema",
    JSON.stringify(schema),
    "--output-format",
    "stream-json",
    "--print",
    prompt,
  ], { cwd: folder, signal, minutes });
  const events = eventsIn(out);
  const strayed = straying(events, await Deno.realPath(folder));
  if (strayed) throw new Error(`The agent looked past the scan: ${strayed}`);
  const result = events.find((e) => e.event === "result")?.result;
  if (result?.status === "SUCCESS" && result.structured_output) {
    return {
      output: JSON.stringify(result.structured_output),
      outOfUsage: false,
    };
  }
  const said = [result?.status, result?.error, err].filter(Boolean)
    .map((part) => {
      const text = z.string().safeParse(part);
      return text.success ? text.data : JSON.stringify(part);
    })
    .join(": ").slice(-MAX_ERROR_TAIL_CHARS) || "Antigravity said nothing.";
  if (OUT_OF_USAGE.test(said) || await isEmpty(command, signal)) {
    return { output: said, outOfUsage: true };
  }
  throw new Error(said);
}

const GlobalArgs = z.object({
  binary: z.string().optional().describe(
    "Path to the agy binary (defaults to GENEALOGY_AGY_BIN or agy on PATH)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const ReadArgs = z.object({
  folder: z.string().min(1).describe(
    "Neutral temporary folder containing only the scan images",
  ),
  prompt: z.string().min(1).describe("Blind reading instructions"),
  schema: JsonObject.describe("JSON Schema the answer must satisfy"),
  model: z.string().min(1).describe("Gemini / Antigravity model identifier"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort level"),
  minutes: z.number().positive().default(20).describe(
    "Timeout in minutes for one scan part",
  ),
});

/** Behavior definition for guarded blind scan reading via Google Antigravity CLI. */
export const behavior = {
  type: "@josh/genealogy/readers/antigravity",
  version: "2026.12.27.1",
  description:
    "Blind scan reader powered by Google Antigravity CLI (`agy`) with sandbox, tool deny rules, and stray-tool rejection.",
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
        "Read one neutral scan folder with Antigravity and reject runs that access outside tools or paths",
      arguments: ReadArgs,
      execute: async (
        args: z.infer<typeof ReadArgs>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs);
        const answer = await askAntigravity({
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
              sealed: false,
              at: now(),
            }),
          ],
        };
      },
    },
  },
};
