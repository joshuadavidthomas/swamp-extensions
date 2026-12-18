// SPDX-License-Identifier: MIT
/**
 * Compare the npm packages the Cloudflare Agents app locks with the latest
 * stable releases on npm, and check that the latest `agents` still exports the
 * subpaths the app imports.
 *
 *   report   Print the differences as Markdown.
 *
 * `report` exits 0 when nothing changed and 10 when something did. Every other
 * status means the check itself failed and says nothing about the packages.
 * @module
 */
import { z } from "npm:zod@4";
import {
  DRIFT_EXIT_CODE,
  type Fetcher,
  fetchPublic,
  fetchText,
  inert,
  isObject,
  type Json,
  type JsonObject,
  parseObject,
  runCheck,
} from "../../scripts/spec_report.ts";
import { locked } from "./lockfile.ts";

/** The packages the app's lock file pins. */
export const APP_PACKAGES = [
  "agents",
  "@cloudflare/computer",
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-durable",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
  "wrangler",
  "@cloudflare/workers-types",
] as const;

/** The packages the container's lock file pins. */
export const CONTAINER_PACKAGES = [
  "agents",
  "@anthropic-ai/claude-code",
  "@openai/codex",
] as const;

/** The `agents` subpaths the app imports; `agents` itself is the package root. */
export const AGENT_IMPORTS = [
  "agents",
  "agents/harness/container",
  "agents/harness/container/runtime",
  "agents/harness/pi",
  "agents/lifecycle",
  "agents/models/pi-ai",
  "agents/routing",
  "agents/tasks",
] as const;

/** Locked versions, by the lock file they came from. */
export interface Pinned {
  app: Map<string, string>;
  container: Map<string, string>;
}

/** Read the pinned versions from both lock files. */
export async function readPinned(
  read: (lockFile: string, name: string) => Promise<string> = locked,
): Promise<Pinned> {
  const [app, container] = await Promise.all([
    Promise.all(
      APP_PACKAGES.map(async (name) =>
        [name, await read("app/package-lock.json", name)] as const
      ),
    ),
    Promise.all(
      CONTAINER_PACKAGES.map(async (name) =>
        [name, await read("app/container/package-lock.json", name)] as const
      ),
    ),
  ]);
  const pinned = { app: new Map(app), container: new Map(container) };
  const appAgents = pinned.app.get("agents");
  const containerAgents = pinned.container.get("agents");
  if (containerAgents !== appAgents) {
    throw new Error(
      `The container's agents package (${containerAgents}) is not the app's (${appAgents}).`,
    );
  }
  return pinned;
}

interface Version {
  major: number;
  minor: number;
  patch: number;
}

/** Parse a stable x.y.z version, rejecting tags and prereleases. */
export function parseVersion(version: string): Version {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`${version} is not a stable npm version.`);
  const [major, minor, patch] = match.slice(1).map(Number);
  return { major, minor, patch };
}

function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Whether a pinned version is older than the latest release. */
export const isBehind = (pinned: string, latest: string): boolean =>
  compareVersions(parseVersion(pinned), parseVersion(latest)) < 0;

/** The registry metadata for one package's latest stable release. */
export interface Latest {
  version: string;
  manifest: JsonObject;
}

/** The registry URL of a package's latest stable release. */
export const latestUrl = (name: string): string =>
  `https://registry.npmjs.org/${name}/latest`;

/** Fetch the latest stable release of each package once. */
export async function fetchLatest(
  fetcher: Fetcher = fetchPublic,
  retryMs = 2_000,
): Promise<Map<string, Latest>> {
  const names = [...new Set<string>([...APP_PACKAGES, ...CONTAINER_PACKAGES])];
  const entries = await Promise.all(
    names.map(async (name): Promise<[string, Latest]> => {
      const url = latestUrl(name);
      const manifest = parseObject(await fetchText(url, fetcher, retryMs), url);
      if (manifest.name !== name) {
        throw new Error(
          `${url} describes ${String(manifest.name)}, not ${name}.`,
        );
      }
      const version = z.string().safeParse(manifest.version);
      if (!version.success) {
        throw new Error(`${url} names no version.`);
      }
      parseVersion(version.data);
      return [name, { version: version.data, manifest }];
    }),
  );
  return new Map(entries);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exportKey(subpath: string): string {
  return subpath === "agents" ? "." : `./${subpath.slice("agents/".length)}`;
}

function offers(exportsMap: Json, subpath: string): boolean {
  const key = exportKey(subpath);
  if (!isObject(exportsMap)) return key === ".";
  if (!Object.keys(exportsMap).some((name) => name.startsWith("."))) {
    return key === ".";
  }
  if (exportsMap[key] !== undefined) return exportsMap[key] !== null;
  for (const [pattern, target] of Object.entries(exportsMap)) {
    if (target === null || !pattern.includes("*")) continue;
    const regex = new RegExp(
      `^${pattern.split("*").map(escapeRegExp).join(".*")}$`,
    );
    if (regex.test(key)) return true;
  }
  return false;
}

/** `agents` subpaths that the given exports map does not offer. */
export function missingExports(
  exportsMap: Json | undefined,
  subpaths: readonly string[] = AGENT_IMPORTS,
): string[] {
  if (exportsMap === undefined) throw new Error("agents has no exports map.");
  return subpaths.filter((subpath) => !offers(exportsMap, subpath));
}

interface PackageEntry {
  name: string;
  scope: string;
  version: string;
}

function packageEntries(pinned: Pinned): PackageEntry[] {
  const entries: PackageEntry[] = [];
  const shared = new Set<string>(APP_PACKAGES);
  for (const name of APP_PACKAGES) {
    const inApp = pinned.app.get(name);
    const inContainer = pinned.container.get(name);
    if (inApp !== undefined && inContainer !== undefined) {
      entries.push({ name, scope: "app and container", version: inApp });
    } else if (inApp !== undefined) {
      entries.push({ name, scope: "app", version: inApp });
    } else if (inContainer !== undefined) {
      entries.push({ name, scope: "container", version: inContainer });
    }
  }
  for (const name of CONTAINER_PACKAGES) {
    if (shared.has(name)) continue;
    const version = pinned.container.get(name);
    if (version !== undefined) {
      entries.push({ name, scope: "container", version });
    }
  }
  return entries;
}

const INSTRUCTIONS = `
## What to do

1. On a new branch, update the package versions in \`app/package.json\` and
   \`app/container/package.json\`, and refresh their lock files. Keep
   \`agents\` the same in both.
2. Run \`deno task pack\` to update \`app/packages.json\`.
3. Run \`deno task check\`, \`deno task test\` and \`deno task test:app\`, and fix
   what fails. If an \`agents\` export is gone, update the imports in \`app/src/\`
   or \`app/container/\` for its replacement.
4. Merge the branch with a pull request that closes this issue. Until the lock
   files are updated, the weekly check keeps this issue up to date.
`;

/** Render the differences as an issue body, or null when there are none. */
export function report(
  pinned: Pinned,
  latest: ReadonlyMap<string, Latest>,
): string | null {
  const behind = packageEntries(pinned).flatMap(({ name, scope, version }) => {
    const latestVersion = latest.get(name)?.version;
    if (latestVersion === undefined) {
      throw new Error(`No latest release was read for ${name}.`);
    }
    if (!isBehind(version, latestVersion)) return [];
    return [
      `- \`${inert(name)}\` (${scope}): pinned \`${
        inert(version)
      }\`, latest \`${inert(latestVersion)}\``,
    ];
  });

  const agentsLatest = latest.get("agents");
  if (agentsLatest === undefined) {
    throw new Error("No latest release was read for agents.");
  }
  const removed = missingExports(agentsLatest.manifest.exports);
  const pinnedAgents = pinned.app.get("agents") ??
    pinned.container.get("agents") ?? "";
  const sections: string[] = [];
  if (behind.length) {
    sections.push(`## Packages behind\n\n${behind.join("\n")}\n`);
  }
  if (removed.length) {
    sections.push(
      `## Exports no longer offered\n\nThe latest \`agents\` release (\`${
        inert(agentsLatest.version)
      }\`) no longer exports these subpaths, pinned at \`${
        inert(pinnedAgents)
      }\`:\n\n${
        removed.map((subpath) => `- \`${inert(subpath)}\``).join("\n")
      }\n`,
    );
  }
  if (!sections.length) return null;
  return `Cloudflare Agents depends on npm packages that differ from the latest stable releases on npm.\n\n${
    sections.join("\n")
  }${INSTRUCTIONS}`;
}

/** Print the differences and return the check's exit status. */
export async function run(
  read: () => Promise<Pinned> = readPinned,
  latest: () => Promise<Map<string, Latest>> = fetchLatest,
  log: (text: string) => void = console.log,
): Promise<number> {
  const body = report(await read(), await latest());
  log(
    body ??
      "The locked npm packages and SDK exports match the latest stable releases.",
  );
  return body === null ? 0 : DRIFT_EXIT_CODE;
}

async function main([mode]: string[]): Promise<number> {
  if (mode === "report") return await run();
  throw new Error("Usage: check_drift.ts report");
}

if (import.meta.main) await runCheck(main);
