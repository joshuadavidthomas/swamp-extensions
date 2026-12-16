// SPDX-License-Identifier: MIT
/**
 * Compare a stable T3 Code release with the snapshot in `spec/`.
 *
 *   update [RELEASE]         Replace the snapshot.
 *   report [RELEASE]         Print the differences as Markdown.
 *   observe FILE [VERSION]   Record a release in FILE, to compare elsewhere.
 *
 * RELEASE is a version, or a FILE that `observe` wrote; without one, it is the
 * latest stable release. Recording a release runs it: see `throwaway.ts`.
 *
 * `report` exits 0 when nothing changed and 10 when something did. Every other
 * status means the check itself failed and says nothing about T3 Code.
 * @module
 */
import {
  type Change,
  compareItems,
  DRIFT_EXIT_CODE,
  inert,
  type Items,
  renderReport,
  runCheck,
} from "../../scripts/spec_report.ts";
import {
  type Part,
  PARTS,
  readRecord,
  readSnapshot,
  type Snapshot,
  writeRecord,
  writeSnapshot,
} from "./snapshot.ts";
import { usedParts } from "./usage.ts";

const HEADINGS = {
  tools: "MCP tools",
  commands: "t3 command",
  api: "Server API",
  events: "Webhook events",
} satisfies Record<Part, string>;
const GROUPS = Object.values(HEADINGS);

const INSTRUCTIONS = `
## What to do

1. On a new branch, refresh the snapshot and read its diff:

   \`\`\`sh
   cd t3code
   deno task spec:update
   git diff spec/
   \`\`\`

2. Run \`deno task check\`, \`deno task test\` and \`deno task test:transport\`. The
   contract tests compare the behaviors with the snapshot, so they fail where
   the extension no longer fits. Fix what fails.
3. Read the changes the tests cannot judge, such as a field that keeps its type
   and changes its meaning.
4. Decide whether to support each new argument or event.
5. Merge the branch with a pull request that closes this issue. Until the
   snapshot is merged, the weekly check keeps this issue up to date.
`;

function items(snapshot: Snapshot): Items {
  return new Map(
    PARTS.flatMap((part) =>
      Object.entries(snapshot[part]).map(([label, value]) =>
        [label, { group: HEADINGS[part], value }] as const
      )
    ),
  );
}

/** Differences between two snapshots. */
export function changes(before: Snapshot, after: Snapshot): Change[] {
  return compareItems(items(before), items(after), GROUPS);
}

/** Name records that changed only where the extension does not look. */
function unused(all: Change[], used: Change[]): string {
  const known = new Set(used.map(({ label }) => label));
  const others = all.filter(({ label }) => !known.has(label))
    .map(({ label }) => `\`${inert(label)}\``);
  if (!others.length) return "";
  return `\nResults also changed in fields that the extension does not read, which are not shown: ${
    others.join(", ")
  }.\n`;
}

const name = ({ release }: Snapshot): string =>
  `\`${inert(release.version)}\` (\`${inert(release.commit.slice(0, 12))}\`)`;

/**
 * Render what changed in what the extension uses as an issue body, or null when
 * nothing did.
 */
export async function report(
  before: Snapshot,
  after: Snapshot,
): Promise<string | null> {
  const [usedBefore, usedAfter] = await usedParts(before, after);
  const found = changes(usedBefore, usedAfter);
  if (!found.length) return null;
  const intro = `T3 Code ${
    name(after)
  } differs from the snapshot in \`t3code/spec/\`, taken from ${
    name(before)
  }, in what the \`t3code\` extension uses.\n${
    unused(changes(before, after), found)
  }${INSTRUCTIONS}`;
  return renderReport(intro, [{ name: "Changes", found }], GROUPS);
}

/** Read a record, or make one by running the release. */
async function take(release?: string): Promise<Snapshot> {
  if (release?.endsWith(".json")) return await readRecord(release);
  // Loaded only here, so comparing two files runs nothing else.
  const { observe } = await import("./observe.ts");
  return await observe(release);
}

async function main([mode, ...args]: string[]): Promise<number> {
  if (mode === "observe" && args[0]?.endsWith(".json")) {
    const snapshot = await take(args[1]);
    await writeRecord(args[0], snapshot);
    console.log(`Recorded T3 Code ${snapshot.release.version}.`);
    return 0;
  }
  if (mode === "update" && args.length < 2) {
    const snapshot = await take(args[0]);
    await writeSnapshot(snapshot);
    console.log(
      `Updated the snapshot in spec/ to T3 Code ${snapshot.release.version}.`,
    );
    return 0;
  }
  if (mode === "report" && args.length < 2) {
    const before = await readSnapshot();
    const after = await take(args[0]);
    const body = await report(before, after);
    console.log(
      body ??
        `T3 Code ${after.release.version} matches the snapshot of ${before.release.version}.`,
    );
    return body === null ? 0 : DRIFT_EXIT_CODE;
  }
  throw new Error(
    "Usage: check_release.ts update|report [VERSION|FILE.json], or observe FILE.json [VERSION]",
  );
}

if (import.meta.main) await runCheck(main);
