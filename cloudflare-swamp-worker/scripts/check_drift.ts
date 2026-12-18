// SPDX-License-Identifier: MIT
/**
 * Compare the npm packages pinned by the Cloudflare Swamp Worker image and app
 * with the latest stable releases on npm, and check that the Dockerfile, the
 * app's Wrangler vars, and its lock file agree.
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
  type JsonObject,
  parseObject,
  runCheck,
} from "../../scripts/spec_report.ts";
import { locked, type Reader } from "./lockfile.ts";

/** The packages the container image pins. */
export const IMAGE_PACKAGES = [
  "@openai/codex",
  "@anthropic-ai/claude-code",
] as const;

/** The packages the app's lock file pins. */
export const APP_PACKAGES = [
  "wrangler",
  "@cloudflare/workers-types",
] as const;

/** Every package whose latest release is checked. */
export const PACKAGES = [...IMAGE_PACKAGES, ...APP_PACKAGES] as const;

/** Locked versions, by the place that pins them. */
export interface Pinned {
  image: Map<string, string>;
  app: Map<string, string>;
}

const root = new URL("..", import.meta.url);
const readFile: Reader = (path) => Deno.readTextFile(new URL(path, root));

function addVersion(
  dockerfile: string,
  label: string,
  arch: "arm64" | "x64",
  pattern: RegExp,
): string {
  const match = pattern.exec(dockerfile);
  if (!match) {
    throw new Error(
      `image/Dockerfile does not add ${label} for linux-${arch} with a sha256 checksum.`,
    );
  }
  return match[1];
}

interface DockerPins {
  codex: string;
  claude: string;
}

/** Read and cross-check the versions and URLs in the image's Dockerfile. */
export function parseDockerfile(dockerfile: string): DockerPins {
  const codex = (arch: "arm64" | "x64"): string =>
    addVersion(
      dockerfile,
      "@openai/codex",
      arch,
      new RegExp(
        `^ADD --checksum=sha256:[0-9a-f]{64} https://registry\\.npmjs\\.org/@openai/codex/-/codex-(\\S+)-linux-${arch}\\.tgz \\S+$`,
        "m",
      ),
    );
  const claude = (arch: "arm64" | "x64"): string =>
    addVersion(
      dockerfile,
      "@anthropic-ai/claude-code",
      arch,
      new RegExp(
        `^ADD --checksum=sha256:[0-9a-f]{64} https://downloads\\.claude\\.ai/claude-code-releases/(\\S+)/linux-${arch}/claude \\S+$`,
        "m",
      ),
    );

  const codexArm64 = codex("arm64");
  const codexX64 = codex("x64");
  if (codexArm64 !== codexX64) {
    throw new Error(
      `image/Dockerfile fetches Codex ${codexArm64} for linux-arm64 and ${codexX64} for linux-x64.`,
    );
  }
  const claudeArm64 = claude("arm64");
  const claudeX64 = claude("x64");
  if (claudeArm64 !== claudeX64) {
    throw new Error(
      `image/Dockerfile fetches Claude Code ${claudeArm64} for linux-arm64 and ${claudeX64} for linux-x64.`,
    );
  }

  const env = /^ENV CODEX_VERSION=(\S+) CLAUDE_VERSION=(\S+)\s*$/m.exec(
    dockerfile,
  );
  if (!env) {
    throw new Error(
      "image/Dockerfile has no ENV CODEX_VERSION=... CLAUDE_VERSION=....",
    );
  }
  const [, codexEnv, claudeEnv] = env;
  if (codexEnv !== codexArm64) {
    throw new Error(
      `image/Dockerfile ENV CODEX_VERSION (${codexEnv}) does not match its Codex URL (${codexArm64}).`,
    );
  }
  if (claudeEnv !== claudeArm64) {
    throw new Error(
      `image/Dockerfile ENV CLAUDE_VERSION (${claudeEnv}) does not match its Claude Code URL (${claudeArm64}).`,
    );
  }

  parseVersion(codexEnv);
  parseVersion(claudeEnv);
  return { codex: codexEnv, claude: claudeEnv };
}

const VersionString = z.string();
const LatestManifestSchema = z.object({ version: z.string() });

/** Read the Codex and Claude Code versions from the app's Wrangler config. */
export function parseWrangler(text: string): DockerPins {
  const wrangler = parseObject(text, "app/wrangler.json");
  const vars = isObject(wrangler.vars) ? wrangler.vars : {};
  const codex = VersionString.safeParse(vars.CODEX_VERSION);
  if (!codex.success) {
    throw new Error("app/wrangler.json has no vars.CODEX_VERSION.");
  }
  const claude = VersionString.safeParse(vars.CLAUDE_VERSION);
  if (!claude.success) {
    throw new Error("app/wrangler.json has no vars.CLAUDE_VERSION.");
  }
  return { codex: codex.data, claude: claude.data };
}

/** Read the pinned versions from the Dockerfile, Wrangler config and lock file. */
export async function readPinned(
  read: Reader = readFile,
): Promise<Pinned> {
  const [dockerfileText, wranglerText, app] = await Promise.all([
    read("image/Dockerfile"),
    read("app/wrangler.json"),
    Promise.all(
      APP_PACKAGES.map(async (name) =>
        [name, await locked("app/package-lock.json", name, read)] as const
      ),
    ),
  ]);
  const dockerfile = parseDockerfile(dockerfileText);
  const wrangler = parseWrangler(wranglerText);
  if (wrangler.codex !== dockerfile.codex) {
    throw new Error(
      `app/wrangler.json CODEX_VERSION (${wrangler.codex}) does not match image/Dockerfile (${dockerfile.codex}).`,
    );
  }
  if (wrangler.claude !== dockerfile.claude) {
    throw new Error(
      `app/wrangler.json CLAUDE_VERSION (${wrangler.claude}) does not match image/Dockerfile (${dockerfile.claude}).`,
    );
  }
  return {
    image: new Map<string, string>([
      ["@openai/codex", dockerfile.codex],
      ["@anthropic-ai/claude-code", dockerfile.claude],
    ]),
    app: new Map(app),
  };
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
  const entries = await Promise.all(
    PACKAGES.map(async (name): Promise<[string, Latest]> => {
      const url = latestUrl(name);
      const manifest = parseObject(await fetchText(url, fetcher, retryMs), url);
      if (manifest.name !== name) {
        throw new Error(
          `${url} describes ${String(manifest.name)}, not ${name}.`,
        );
      }
      const parsed = LatestManifestSchema.safeParse(manifest);
      if (!parsed.success) {
        throw new Error(`${url} names no version.`);
      }
      const { version } = parsed.data;
      parseVersion(version);
      return [name, { version, manifest }];
    }),
  );
  return new Map(entries);
}

interface PackageEntry {
  name: string;
  scope: string;
  version: string;
}

function packageEntries(pinned: Pinned): PackageEntry[] {
  const entries: PackageEntry[] = [];
  for (const name of IMAGE_PACKAGES) {
    const version = pinned.image.get(name);
    if (version !== undefined) {
      entries.push({ name, scope: "image", version });
    }
  }
  for (const name of APP_PACKAGES) {
    const version = pinned.app.get(name);
    if (version !== undefined) {
      entries.push({ name, scope: "app", version });
    }
  }
  return entries;
}

const INSTRUCTIONS = `
## What to do

1. Update the Codex and Claude Code versions, URLs, checksums, and \`ENV\` in
   \`image/Dockerfile\` and the matching vars in \`app/wrangler.json\`.
2. Update \`wrangler\` or \`@cloudflare/workers-types\` in \`app/package.json\`
   and refresh \`app/package-lock.json\`.
3. Run \`deno task pack\` to update \`app/packages.json\`.
4. Run \`deno task check\`, \`deno task test\` and \`deno task test:app\`, and fix
   what fails.
5. Merge the branch with a pull request that closes this issue. Until the pins
   are updated, the weekly check keeps this issue up to date.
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
  if (!behind.length) return null;
  return `The Cloudflare Swamp Worker pins npm packages that differ from the latest stable releases on npm.\n\n## Packages behind\n\n${
    behind.join("\n")
  }\n${INSTRUCTIONS}`;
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
      "The pinned npm packages match the latest stable releases on npm.",
  );
  return body === null ? 0 : DRIFT_EXIT_CODE;
}

async function main([mode]: string[]): Promise<number> {
  if (mode === "report") return await run();
  throw new Error("Usage: check_drift.ts report");
}

if (import.meta.main) await runCheck(main);
