// SPDX-License-Identifier: MIT
/**
 * Compare Fly's published Sprites API specs with the snapshots in `spec/`.
 *
 *   update   Replace the snapshots with the specs published now.
 *   report   Print the differences as Markdown.
 *
 * `report` exits 0 when nothing changed and 10 when something did. Every other
 * status means the check itself failed and says nothing about the spec.
 * @module
 */
import {
  SPRITES_API_VERSION,
  SPRITES_API_VERSION_HEADER,
} from "../extensions/models/_lib/core.ts";
import {
  type Change,
  child,
  compare,
  compareItems,
  DRIFT_EXIT_CODE,
  type Fetcher,
  fetchPublic,
  fetchText,
  inert,
  isObject,
  type Items,
  type Json,
  type JsonObject,
  normalizeSpec,
  parseObject,
  renderReport,
  runCheck,
} from "../../scripts/spec_report.ts";

const OPENAPI_URL =
  `https://api.sprites.dev/openapi.json?version=${SPRITES_API_VERSION}`;
const ASYNCAPI_URL =
  `https://docs.fly.io/sprites/api/${SPRITES_API_VERSION}/asyncapi.json`;
/** `docs.fly.io/sprites/llms.txt` serves this same index. */
const INDEX_URL = "https://docs.fly.io/llms.txt";

export type Specs = {
  openapi: JsonObject;
  asyncapi: JsonObject;
  versions: string[];
};

// Normalization

function isVersionHeader(name: Json | undefined): boolean {
  return String(name).toLowerCase() ===
    SPRITES_API_VERSION_HEADER.toLowerCase();
}
function isErrorStatus(status: string): boolean {
  return /^[45]/.test(status) || status === "default";
}
/** The version header, and error responses. */
function isNoise(parent: string, item: Json, name?: string): boolean {
  if (name === undefined) {
    return parent === "parameters" && isObject(item) &&
      isVersionHeader(item.name);
  }
  return isVersionHeader(name) ||
    (parent === "responses" && isErrorStatus(name));
}

function references(value: Json, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) references(item, found);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref") found.add(String(item));
      else references(item, found);
    }
  }
  return found;
}
/** Every component reachable from the given references. */
function reachable(
  components: Map<string, Json>,
  roots: Iterable<string>,
): Set<string> {
  const seen = new Set<string>();
  const pending = [...roots];
  for (let ref = pending.pop(); ref !== undefined; ref = pending.pop()) {
    const component = components.get(ref);
    if (component === undefined || seen.has(ref)) continue;
    seen.add(ref);
    pending.push(...references(component));
  }
  return seen;
}
function componentMap(document: JsonObject): Map<string, Json> {
  return new Map(
    Object.entries(child(document, "components")).flatMap(([kind, group]) =>
      isObject(group)
        ? Object.entries(group).map(([name, value]): [string, Json] => [
          `#/components/${kind}/${name}`,
          value,
        ])
        : []
    ),
  );
}

/** Sort keys and drop prose, error responses, their schemas, and the version header. */
export function normalize(document: JsonObject): JsonObject {
  const result = normalizeSpec(document, isNoise);
  if (!isObject(result)) throw new Error("A spec must be a JSON object.");

  const errors: Json[] = Object.values(child(document, "paths")).flatMap(
    (path) =>
      isObject(path)
        ? Object.values(path).flatMap((operation) =>
          Object.entries(child(operation, "responses"))
            .filter(([status]) => isErrorStatus(status))
            .map(([, response]) => response)
        )
        : [],
  );
  const errorOnly = reachable(componentMap(document), references(errors));
  const components = componentMap(result);
  const { components: _, ...routes } = result;
  // Components that nothing references are kept: only errors are noise.
  const roots = references(routes);
  for (const ref of components.keys()) if (!errorOnly.has(ref)) roots.add(ref);
  const kept = reachable(components, roots);
  for (const ref of components.keys()) {
    if (kept.has(ref)) continue;
    const parts = ref.split("/");
    const kind = parts[2];
    delete child(result.components, kind)[parts.slice(3).join("/")];
  }
  return result;
}

/** Dated API versions that Fly's documentation index links to. */
export function apiVersions(index: string): string[] {
  const versions = new Set(
    Array.from(
      index.matchAll(/\/sprites\/api\/(\d{4}-\d{2}-\d{2}[\w.-]*)\//g),
      (match) => match[1],
    ),
  );
  if (!versions.size) {
    throw new Error(`${INDEX_URL} links to no dated Sprites API version.`);
  }
  return [...versions].sort(compare);
}

// Comparison

const GROUPS = ["Operations", "Schemas and messages", "Other"] as const;
type Group = typeof GROUPS[number];
const METHODS = new Set([
  "delete",
  "get",
  "head",
  "options",
  "patch",
  "post",
  "put",
  "trace",
]);

/** Split a spec into the parts a maintainer reasons about. */
function items(document: JsonObject): Items {
  const result: Items = new Map();
  const add = (group: Group, label: string, value: Json): void => {
    result.set(label, { group, value });
  };
  const { paths, channels, operations, components, ...rest } = document;
  for (const [path, entry] of Object.entries(isObject(paths) ? paths : {})) {
    for (const [key, value] of Object.entries(isObject(entry) ? entry : {})) {
      if (METHODS.has(key)) {
        add("Operations", `${key.toUpperCase()} ${path}`, value);
      } else add("Operations", `${path} (${key})`, value);
    }
  }
  for (
    const [name, value] of Object.entries(isObject(channels) ? channels : {})
  ) add("Operations", `channel ${name}`, value);
  for (
    const [name, value] of Object.entries(
      isObject(operations) ? operations : {},
    )
  ) add("Operations", `operation ${name}`, value);
  for (
    const [kind, group] of Object.entries(
      isObject(components) ? components : {},
    )
  ) {
    for (const [name, value] of Object.entries(isObject(group) ? group : {})) {
      if (kind === "schemas") add("Schemas and messages", name, value);
      else if (kind === "messages") {
        add("Schemas and messages", `message ${name}`, value);
      } else add("Other", `components.${kind}.${name}`, value);
    }
  }
  for (const [key, value] of Object.entries(rest)) add("Other", key, value);
  return result;
}

/** Differences between two normalized specs, grouped and ordered for reading. */
export function changes(before: JsonObject, after: JsonObject): Change[] {
  return compareItems(items(before), items(after), [...GROUPS]);
}

// Report

const INSTRUCTIONS = `
## What to do

1. On a new branch, refresh the snapshots and read their diff:

   \`\`\`sh
   cd sprites
   deno task spec:update
   git diff spec/
   \`\`\`

2. Compare each change with the client in \`sprites/extensions/models/\`. The
   tests use fixtures written by hand, so passing tests do not prove that the
   client matches the new spec.
3. Run \`deno task check\`, \`deno task test\` and \`deno task test:transport\`, and
   fix what fails.
4. Decide whether to support each new operation.
5. Merge the branch with a pull request that closes this issue. Until the
   snapshots are merged, the weekly check keeps this issue up to date.
`;

/** Render the differences as an issue body, or null when there are none. */
export function report(before: Specs, after: Specs): string | null {
  const added = after.versions.filter((v) => !before.versions.includes(v));
  const removed = before.versions.filter((v) => !after.versions.includes(v));
  const sections = [
    {
      name: "HTTP API (OpenAPI)",
      source: OPENAPI_URL,
      found: changes(before.openapi, after.openapi),
    },
    {
      name: "WebSocket API (AsyncAPI)",
      source: ASYNCAPI_URL,
      found: changes(before.asyncapi, after.asyncapi),
    },
  ].filter(({ found }) => found.length);
  if (!added.length && !removed.length && !sections.length) return null;

  let intro =
    `Fly's published Sprites API differs from the snapshots in \`sprites/spec/\`. The client targets version \`${SPRITES_API_VERSION}\`.\n${INSTRUCTIONS}`;
  if (added.length || removed.length) {
    intro += `\n## API versions\n\n${
      [
        ...added.map((version) => `- Added \`${inert(version)}\``),
        ...removed.map((version) => `- No longer listed \`${inert(version)}\``),
      ].slice(0, 50).join("\n")
    }\n\nSource: ${INDEX_URL}\n`;
  }

  return renderReport(intro, sections, [...GROUPS]);
}

// Sources

/** Reject a document that is not the requested spec, so it cannot pass for drift. */
function parseSpec(
  text: string,
  source: string,
  format: "openapi" | "asyncapi",
  routes: "paths" | "channels",
): JsonObject {
  const document = parseObject(text, source);
  if (document[format] === undefined) {
    throw new Error(`${source} is not an ${format} document.`);
  }
  const version = child(document, "info").version;
  if (version !== SPRITES_API_VERSION) {
    throw new Error(
      `${source} describes version ${version}, not ${SPRITES_API_VERSION}.`,
    );
  }
  if (!Object.keys(child(document, routes)).length) {
    throw new Error(`${source} has no ${routes}.`);
  }
  return document;
}

/** Fetch and normalize everything. One bad source fails the whole check. */
export async function fetchSpecs(
  fetcher: Fetcher = fetchPublic,
  retryMs = 2_000,
): Promise<Specs> {
  const [openapi, asyncapi, index] = await Promise.all(
    [OPENAPI_URL, ASYNCAPI_URL, INDEX_URL].map((url) =>
      fetchText(url, fetcher, retryMs)
    ),
  );
  return {
    openapi: normalize(parseSpec(openapi, OPENAPI_URL, "openapi", "paths")),
    asyncapi: normalize(
      parseSpec(asyncapi, ASYNCAPI_URL, "asyncapi", "channels"),
    ),
    versions: apiVersions(index),
  };
}

const SNAPSHOTS = {
  openapi: new URL("../spec/openapi.json", import.meta.url),
  asyncapi: new URL("../spec/asyncapi.json", import.meta.url),
  versions: new URL("../spec/api-versions.json", import.meta.url),
};

export async function readSnapshots(): Promise<Specs> {
  const [openapi, asyncapi, versionText] = await Promise.all([
    Deno.readTextFile(SNAPSHOTS.openapi),
    Deno.readTextFile(SNAPSHOTS.asyncapi),
    Deno.readTextFile(SNAPSHOTS.versions),
  ]);
  const { versions } = parseObject(versionText, "spec/api-versions.json");
  if (!Array.isArray(versions) || !versions.length) {
    throw new Error("spec/api-versions.json lists no versions.");
  }
  return {
    openapi: parseSpec(openapi, "spec/openapi.json", "openapi", "paths"),
    asyncapi: parseSpec(
      asyncapi,
      "spec/asyncapi.json",
      "asyncapi",
      "channels",
    ),
    versions: versions.map(String),
  };
}
async function writeSnapshots(specs: Specs): Promise<void> {
  const write = (url: URL, value: Json): Promise<void> =>
    Deno.writeTextFile(url, `${JSON.stringify(value, null, 2)}\n`);
  await write(SNAPSHOTS.openapi, specs.openapi);
  await write(SNAPSHOTS.asyncapi, specs.asyncapi);
  await write(SNAPSHOTS.versions, { versions: specs.versions });
}

async function main([mode]: string[]): Promise<number> {
  if (mode === "update") {
    await writeSnapshots(await fetchSpecs());
    console.log("Updated the snapshots in spec/.");
    return 0;
  }
  if (mode === "report") {
    const body = report(await readSnapshots(), await fetchSpecs());
    console.log(body ?? "The published specs match the snapshots.");
    return body === null ? 0 : DRIFT_EXIT_CODE;
  }
  throw new Error("Usage: check_spec.ts update|report");
}

if (import.meta.main) await runCheck(main);
