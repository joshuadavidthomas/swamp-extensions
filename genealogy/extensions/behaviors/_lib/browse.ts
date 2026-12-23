import { browseCli } from "./browse_cli.ts";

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

/** Add one here, then name it in GENEALOGY_BROWSER_DRIVER. */
export const DRIVERS: Record<string, BrowserDriver> = { browse: browseCli };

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

/** Run a page script in whichever browser is set up. */
export async function browse(
  code: string,
  signal: AbortSignal,
  beforeClosing: () => Promise<void> = () => Promise.resolve(),
): Promise<unknown> {
  const { run, isOffline } = driver();
  try {
    return await run(UNTIL + code, signal, beforeClosing);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    if (isOffline(said)) throw new Error(`The ${OFFLINE}: ${said}`);
    throw error;
  }
}
