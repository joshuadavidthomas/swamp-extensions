import { join } from "jsr:@std/path@1.1.2";
import type { JsonRecord } from "./runtime.ts";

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
export const OUT_OF_USAGE =
  /usage limit|rate limit|too many requests|quota|exhausted|overloaded|at capacity/i;

/**
 * Ask Codex about the pictures in one folder. @swamp/agent-runner can't turn
 * its tools off, and its read-only sandbox can still read the whole disk and
 * search the web, so a reading made that way wouldn't be blind.
 */
export async function askCodex({ folder, prompt, schema, ...settings }: {
  folder: string;
  prompt: string;
  schema: JsonRecord;
  model: string;
  effort: string;
  signal: AbortSignal;
}): Promise<{ output: string; outOfUsage: boolean }> {
  const scratch = await Deno.makeTempDir();
  try {
    const [schemaFile, answerFile] = ["schema.json", "answer.json"]
      .map((name) => join(scratch, name));
    await Deno.writeTextFile(schemaFile, JSON.stringify(schema));
    // swamp-quality-ignore deno-command
    const { success, stdout, stderr } = await new Deno.Command("codex", {
      args: [
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
        ...["--sandbox", "read-only"],
        ...["-c", "approval_policy=never"],
        ...["-c", 'web_search="disabled"'],
        ...["-c", `model_reasoning_effort=${settings.effort}`],
        ...OFF.flatMap((feature) => ["--disable", feature]),
        ...["-m", settings.model],
        ...["--output-schema", schemaFile],
        ...["-o", answerFile],
        prompt,
      ],
      cwd: folder,
      stdin: "null",
      signal: settings.signal,
    }).output();
    const output = await Deno.readTextFile(answerFile).catch(() => "");
    if (success && output) return { output, outOfUsage: false };
    const said = problemsIn(new TextDecoder().decode(stdout)) ||
      new TextDecoder().decode(stderr).trim().slice(-500);
    return { output: said, outOfUsage: OUT_OF_USAGE.test(said) };
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
}

/** What went wrong, from the events Codex prints one to a line. */
export function problemsIn(events: string): string {
  return events.split("\n").flatMap((line) => {
    try {
      const { type, message, error } = JSON.parse(line);
      if (type === "error") return [String(message)];
      return type === "turn.failed" ? [String(error?.message)] : [];
    } catch {
      return [];
    }
  }).join("\n");
}
