import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { OUT_OF_USAGE } from "./codex.ts";
import { runCommand } from "./command.ts";
import { JsonObject, type JsonRecord } from "./runtime.ts";

/**
 * Antigravity obeys these even when nobody is there to ask. It has no rule for
 * web search, other agents or files elsewhere, so `straying` looks for those.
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

/**
 * Ask Gemini about the pictures in one folder, through Google's Antigravity
 * program and whichever account it is signed in to.
 */
export async function askAntigravity(
  { folder, prompt, schema, model, effort, signal, minutes }: {
    folder: string;
    prompt: string;
    schema: JsonRecord;
    model: string;
    effort: string;
    signal: AbortSignal;
    minutes: number;
  },
  program?: string[],
): Promise<{ output: string; outOfUsage: boolean }> {
  const command = program ?? [await findAntigravity()];
  const { out, err } = await runCommand([
    ...command,
    ...["--settings", JSON.stringify({ permissions: { deny: DENY } })],
    "--sandbox",
    "--no-server",
    "--disable-slash-commands",
    ...["--model", model],
    ...["--effort", effort],
    ...["--json-schema", JSON.stringify(schema)],
    ...["--output-format", "stream-json"],
    ...["--print", prompt],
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
    .join(": ").slice(-500) || "Antigravity said nothing.";
  if (OUT_OF_USAGE.test(said) || await isEmpty(command, signal)) {
    return { output: said, outOfUsage: true };
  }
  throw new Error(said);
}

/** Its own error may not say why it stopped, but its usage report does. */
async function isEmpty(command: string[], signal: AbortSignal) {
  const { out } = await runCommand([...command, "usage"], {
    signal,
    minutes: 1,
  });
  return /^Gemini Models\t.*\t0%/m.test(out);
}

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

/** The first thing the agent did besides looking in its folder, if anything. */
export function straying(events: Event[], folder: string): string | null {
  for (const { step_update: step } of events) {
    if (step?.step_type !== "tool") continue;
    const tool = step.tool_name ?? "a tool without a name";
    if (!LOOKING.includes(tool)) return tool;
    const paths = Object.values(step.tool_info?.parameters ?? {})
      .flatMap((v) => {
        const text = z.string().safeParse(v);
        return text.success && text.data.startsWith("/") ? [text.data] : [];
      });
    // A Mac's temporary folder goes by two names, with and without /private.
    const plain = (path: string) => path.replace(/^\/private\//, "/");
    const outside = paths.find((path) =>
      path.split("/").includes("..") ||
      !`${plain(path)}/`.startsWith(`${plain(folder)}/`)
    );
    if (outside) return `${tool} ${outside}`;
  }
  return null;
}

/** `agy` if it is installed, or else the newest copy T3 Code keeps for itself. */
async function findAntigravity(): Promise<string> {
  const isFile = (path: string) =>
    Deno.stat(path).then((s) => s.isFile, () => false);
  for (const folder of (Deno.env.get("PATH") ?? "").split(":")) {
    if (folder && await isFile(join(folder, "agy"))) return join(folder, "agy");
  }
  const versions = join(
    Deno.env.get("HOME") ?? "",
    ".t3/tools/antigravity-acp",
    `${Deno.build.os}-${Deno.build.arch === "aarch64" ? "arm64" : "x64"}`,
    "versions",
  );
  let newest = { path: "", at: -1 };
  try {
    for await (const { name } of Deno.readDir(versions)) {
      const path = join(versions, name, "antigravity");
      const at = await Deno.stat(path).then((s) => +(s.mtime ?? 0), () => -1);
      if (at > newest.at) newest = { path, at };
    }
  } catch {
    // T3 Code has never fetched one.
  }
  if (!newest.path) throw new Error("Install Antigravity's agy command first.");
  return newest.path;
}
