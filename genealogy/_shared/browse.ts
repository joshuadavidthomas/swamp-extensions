import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { browseCli } from "./browse_cli.ts";
import { runCommand } from "./command.ts";

/** What the sites need from a browser. Nothing else knows which one it is. */
export type BrowserDriver = {
  /**
   * Run a script in a tab of its own and return its JSON. The script is the
   * body of an async function with a Playwright `page`. Call `beforeClosing`
   * once it has finished, then close the tab whether or not anything worked.
   */
  run: (
    script: string,
    signal: AbortSignal,
    beforeClosing: () => Promise<void>,
  ) => Promise<unknown>;
  /** Where this browser saves files. */
  downloadsFolder: () => string;
  /** Whether an error means the browser is closed, so no page is to blame. */
  isOffline: (error: string) => boolean;
};

export type DriverRegistry = Record<string, BrowserDriver>;

function parseJsonCommand(trimmed: string): string[] {
  let parsed;
  try {
    parsed = z.array(z.string().min(1)).min(1).safeParse(JSON.parse(trimmed));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`GENEALOGY_BROWSER_COMMAND is invalid JSON: ${message}`);
  }
  if (!parsed.success) {
    throw new Error(
      "GENEALOGY_BROWSER_COMMAND JSON array must contain at least one non-empty string.",
    );
  }
  return parsed.data;
}

/** Parse GENEALOGY_BROWSER_COMMAND as either a JSON string array or whitespace tokens. */
function parseCommandEnv(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) return parseJsonCommand(trimmed);
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    throw new Error("GENEALOGY_BROWSER_COMMAND must not be empty.");
  }
  return parts;
}

/**
 * Generic command-backed browser driver. Set GENEALOGY_BROWSER_DRIVER=command
 * and GENEALOGY_BROWSER_COMMAND to a program that reads the Playwright page
 * script from stdin and prints its JSON result on stdout.
 */
export const commandDriver: BrowserDriver = {
  downloadsFolder: () =>
    Deno.env.get("GENEALOGY_BROWSER_DOWNLOADS") ||
    join(Deno.env.get("HOME") ?? "", "Downloads"),
  isOffline: (error) => {
    const pattern = Deno.env.get("GENEALOGY_BROWSER_OFFLINE_PATTERN");
    if (pattern && new RegExp(pattern, "i").test(error)) return true;
    return /browser isn't connected/i.test(error);
  },
  run: async (script, signal, beforeClosing) => {
    const raw = Deno.env.get("GENEALOGY_BROWSER_COMMAND");
    if (!raw) {
      throw new Error(
        "Set GENEALOGY_BROWSER_COMMAND when GENEALOGY_BROWSER_DRIVER is command.",
      );
    }
    const parts = parseCommandEnv(raw);
    const { code, out, err } = await runCommand(parts, {
      input: script,
      signal,
      minutes: 2,
    });
    const line = out.split("\n").find((l) => /^[{[]/.test(l));
    if (code !== 0 || !line) {
      throw new Error(`${parts[0]} failed (${code}): ${err || out}`);
    }
    await beforeClosing();
    return JSON.parse(line);
  },
};

/** Add one here, then name it in GENEALOGY_BROWSER_DRIVER. */
export const DRIVERS: DriverRegistry = {
  browse: browseCli,
  command: commandDriver,
};

function driver(): BrowserDriver {
  const name = Deno.env.get("GENEALOGY_BROWSER_DRIVER") || "browse";
  const found = DRIVERS[name];
  if (!found) {
    throw new Error(
      `GENEALOGY_BROWSER_DRIVER is ${name}. It can be ${
        Object.keys(DRIVERS).join(", ")
      }.`,
    );
  }
  return found;
}

/** Where the browser we drive saves its files. */
export const downloadsFolder = () => driver().downloadsFolder();

/** The queue looks for this in an error. It then waits without using a try. */
export const OFFLINE = "browser isn't connected";

/**
 * `until(test, tries)` for page scripts. These sites stall in a tab nobody is
 * looking at, and taking a screenshot makes the browser draw it.
 */
const UNTIL = `
const until = async (test, tries = 25) => {
  for (let i = 0; i < tries; i++) {
    await page.screenshot();
    if (await page.evaluate(test)) return true;
    await page.waitForTimeout(500);
  }
  return false;
};`;

/**
 * `answersTo(press, site)` for page scripts: press a download button, and say
 * what the site answered. Only the status and the plain address are kept.
 * Headers and queries can hold sign-ins. Not every browser we drive can listen
 * in, and the download still works without. A file that opens in its own tab
 * leaves a refusal there, so those tabs are read too, then closed.
 */
const ANSWERS = `
const answersTo = async (press, site, wait = 4000) => {
  const listening = typeof network !== "undefined" &&
    await network.start().then(() => true, () => false);
  await press();
  await page.waitForTimeout(wait);
  const heard = listening ? await network.stop().catch(() => null) : null;
  const tabs = [];
  for (const tab of context.pages().slice(1)) {
    const seen = await tab.evaluate(() => ({
      status: performance.getEntriesByType("navigation")[0]?.responseStatus || null,
      host: location.hostname,
      path: location.pathname,
      type: document.contentType,
    })).catch(() => null);
    // A tab still waiting for its file has no address yet. Closing it would stop the file.
    if (seen && (seen.host === site || seen.host.endsWith("." + site))) {
      await tab.close().catch(() => {});
      tabs.push({
        status: seen.status,
        from: (seen.host + seen.path).slice(0, 200),
        type: seen.type.slice(0, 60),
      });
    }
  }
  const answers = (heard?.exchanges ?? []).flatMap(({ request, response }) => {
    const { hostname, pathname } = new URL(request.url);
    if (hostname !== site && !hostname.endsWith("." + site)) return [];
    const type = response?.headers?.find((h) => /^content-type$/i.test(h.name));
    return [{
      status: response?.status ?? null,
      from: (hostname + pathname).slice(0, 200),
      type: (type?.value ?? "").slice(0, 60),
    }];
  });
  return [...answers, ...tabs].slice(-20);
};`;

/**
 * What a page script returns when the site sends the browser off to sign in. The
 * script is lost with its page, so without this it looks like a broken page.
 */
const SIGNED_OUT = {
  loaded: false,
  total: null,
  hits: [],
  ark: "",
  image: "",
  title: "",
  text: "Sign in",
};
const sentToSignIn = (error: string) =>
  /navigated to https?:\/\/[^\s?]*\/(?:login|log-in|signin|sign-in)\b/i.test(
    error,
  );

/** Run a page script in whichever browser is set up. */
export async function browse(
  code: string,
  signal: AbortSignal,
  beforeClosing: () => Promise<void> = () => Promise.resolve(),
): Promise<unknown> {
  const { run, isOffline } = driver();
  try {
    return await run(UNTIL + ANSWERS + code, signal, beforeClosing);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    if (isOffline(said)) throw new Error(`The ${OFFLINE}: ${said}`);
    if (sentToSignIn(said)) return SIGNED_OUT;
    throw error;
  }
}
