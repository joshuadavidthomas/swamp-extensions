import type { BrowserDriver } from "./browse.ts";

/**
 * A browser kept for research, apart from the person's own: a folder holding
 * its profile, its `browse` relay and its downloads. Unset, we use theirs.
 */
const own = () => Deno.env.get("GENEALOGY_BROWSER");

async function run(args: string[], input: string, signal?: AbortSignal) {
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(`${Deno.env.get("HOME")}/.local/bin/browse`, {
    args,
    env: own()
      ? {
        OPENCODE_BROWSER_HOME: `${own()}/relay`,
        OPENCODE_BROWSER_PORT: "19997",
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

/** Chrome through OpenCode's `browse` command and its extension. */
export const browseCli: BrowserDriver = {
  downloadsFolder: () =>
    own() ? `${own()}/downloads` : `${Deno.env.get("HOME")}/Downloads`,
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
      await run(["tabs", "close", "--tab", tab], "");
    }
  },
};
