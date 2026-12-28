import { join } from "jsr:@std/path@1.1.2";
import type { BrowserDriver } from "./browse.ts";

/**
 * A browser kept for research, apart from the person's own: a folder holding
 * its profile, its `browse` relay and its downloads. Unset, we use theirs.
 */
const own = () => Deno.env.get("GENEALOGY_BROWSER");

/** Locate the `browse` binary via GENEALOGY_BROWSER_BIN, PATH, or ~/.local/bin/browse. */
async function findBrowseBin(): Promise<string> {
  const explicit = Deno.env.get("GENEALOGY_BROWSER_BIN");
  if (explicit) return explicit;
  const isFile = (path: string) =>
    Deno.stat(path).then((s) => s.isFile, () => false);
  for (const dir of (Deno.env.get("PATH") ?? "").split(":")) {
    if (dir && await isFile(join(dir, "browse"))) return join(dir, "browse");
  }
  return join(Deno.env.get("HOME") ?? "", ".local/bin/browse");
}

async function run(args: string[], input: string, signal?: AbortSignal) {
  const bin = await findBrowseBin();
  const port = Deno.env.get("GENEALOGY_BROWSER_PORT") || "19997";
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(bin, {
    args,
    env: own()
      ? {
        OPENCODE_BROWSER_HOME: `${own()}/relay`,
        OPENCODE_BROWSER_PORT: port,
        OPENCODE_BROWSER_AUTO_UPDATE: "off",
      }
      : {},
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal,
  }).spawn();
  const stdin = child.stdin.getWriter();
  await stdin.write(new TextEncoder().encode(input));
  await stdin.close();
  const { success, stdout, stderr } = await child.output();
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  return { success, out: text(stdout), err: text(stderr) };
}

/** Chrome through a `browse` CLI relay (configurable via GENEALOGY_BROWSER_*). */
export const browseCli: BrowserDriver = {
  downloadsFolder: () => {
    const configured = Deno.env.get("GENEALOGY_BROWSER_DOWNLOADS");
    if (configured) return configured;
    const ownDir = own();
    if (ownDir) return join(ownDir, "downloads");
    return join(Deno.env.get("HOME") ?? "", "Downloads");
  },
  isOffline: (error) => /paired browser isn't connected/i.test(error),
  run: async (script, signal, beforeClosing) => {
    // Pages are only drawn in a window's front tab. In a browser of our own
    // each tab gets a window; in the person's own that would be in their way.
    const opened = await run(
      own()
        ? ["tabs", "new", "--newWindow", "--group", crypto.randomUUID()]
        : ["tabs", "new", "--keepVisible", "--group", "genealogy"],
      "",
      signal,
    );
    const tab = /"tab":\s*(\d+)/.exec(opened.out)?.[1];
    if (!tab) throw new Error(`browse has no tab: ${opened.err || opened.out}`);
    try {
      const { success, out, err } = await run(
        ["execute", "--file", "-", "--tab", tab, "--timeoutMs", "60000"],
        script,
        signal,
      );
      const line = out.split("\n").find((l) => /^[{[]/.test(l));
      if (!success || !line) throw new Error(`browse failed: ${err || out}`);
      await beforeClosing();
      return JSON.parse(line);
    } finally {
      // No signal, so a cancelled run still closes its tab.
      try {
        await run(["tabs", "close", "--tab", tab], "");
      } catch (closeError) {
        console.error(
          `Failed to close browse tab ${tab}:`,
          closeError instanceof Error ? closeError.message : String(closeError),
        );
      }
    }
  },
};
