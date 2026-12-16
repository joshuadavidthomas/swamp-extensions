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

export const DRIFT_EXIT_CODE = 10;
/** GitHub rejects issue bodies over 65,536 characters. */
export const MAX_REPORT_BYTES = 60_000;
const MAX_SUMMARY_BYTES = 25_000;
const MAX_LINES_PER_ITEM = 60;
const MAX_LINE_LENGTH = 300;

const OPENAPI_URL =
  `https://api.sprites.dev/openapi.json?version=${SPRITES_API_VERSION}`;
const ASYNCAPI_URL =
  `https://docs.fly.io/sprites/api/${SPRITES_API_VERSION}/asyncapi.json`;
/** `docs.fly.io/sprites/llms.txt` serves this same index. */
const INDEX_URL = "https://docs.fly.io/llms.txt";

export type Json = string | number | boolean | null | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };
export type Specs = {
  openapi: JsonObject;
  asyncapi: JsonObject;
  versions: string[];
};

function isObject(value: Json | undefined): value is JsonObject {
  return value instanceof Object && !Array.isArray(value);
}
function child(value: Json | undefined, key: string): JsonObject {
  const found = isObject(value) ? value[key] : undefined;
  return isObject(found) ? found : {};
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function sortedEntries(value: JsonObject): [string, Json][] {
  return Object.entries(value).sort(([a], [b]) => compare(a, b));
}

// Normalization

/** Text for readers. These are keywords only where a key is not a user-chosen name. */
const PROSE = new Set([
  "contact",
  "description",
  "example",
  "examples",
  "externalDocs",
  "license",
  "summary",
  "tags",
  "termsOfService",
  "title",
]);
/** Objects whose keys are names, so a property called `description` survives. */
const NAME_MAPS = new Set([
  "$defs",
  "callbacks",
  "channels",
  "content",
  "dependentSchemas",
  "encoding",
  "headers",
  "links",
  "messages",
  "operations",
  "parameters",
  "pathItems",
  "paths",
  "patternProperties",
  "properties",
  "requestBodies",
  "responses",
  "schemas",
  "securitySchemes",
  "servers",
  "variables",
  "webhooks",
]);
/** Values that are data, not nested spec objects. */
const LITERALS = new Set([
  "const",
  "default",
  "dependentRequired",
  "enum",
  "mapping",
  "required",
  "scopes",
  "security",
]);
/** Arrays whose order carries no meaning. */
const SETS = new Set([
  "allOf",
  "anyOf",
  "enum",
  "messages",
  "oneOf",
  "parameters",
  "required",
  "security",
  "type",
]);

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    sortedEntries(value).map(([key, item]) => [key, sortKeys(item)]),
  );
}
function isVersionHeader(name: Json | undefined): boolean {
  return String(name).toLowerCase() ===
    SPRITES_API_VERSION_HEADER.toLowerCase();
}
function isErrorStatus(status: string): boolean {
  return /^[45]/.test(status) || status === "default";
}
/** AsyncAPI `headers` is a schema; OpenAPI `headers` maps names to headers. */
function isNameMap(key: string, value: Json): boolean {
  return NAME_MAPS.has(key) &&
    !(key === "headers" && isObject(value) &&
      ("$ref" in value || "properties" in value));
}

function normalizeNode(value: Json, names = false, parent = ""): Json {
  if (Array.isArray(value)) {
    const items = value
      .filter((item) =>
        !(parent === "parameters" && isObject(item) &&
          isVersionHeader(item.name))
      )
      .map((item) => normalizeNode(item));
    return SETS.has(parent) ? sortSet(items) : items;
  }
  if (!isObject(value)) return value;
  const result: [string, Json][] = [];
  for (const [key, item] of sortedEntries(value)) {
    if (names) {
      if (isVersionHeader(key)) continue;
      if (parent === "responses" && isErrorStatus(key)) continue;
      result.push([key, normalizeNode(item)]);
    } else if (PROSE.has(key)) {
      continue;
    } else if (LITERALS.has(key)) {
      const literal = sortKeys(item);
      result.push([
        key,
        SETS.has(key) && Array.isArray(literal) ? sortSet(literal) : literal,
      ]);
    } else {
      result.push([key, normalizeNode(item, isNameMap(key, item), key)]);
    }
  }
  return Object.fromEntries(result);
}
function sortSet(items: Json[]): Json[] {
  return items
    .map((item) => ({ item, text: JSON.stringify(item) }))
    .sort((a, b) => compare(a.text, b.text))
    .map(({ item }) => item);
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
  const result = normalizeNode(document);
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
    const [, , kind, ...name] = ref.split("/");
    delete child(result.components, kind)[name.join("/")];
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

type Group = "Operations" | "Schemas and messages" | "Other";
const GROUPS: Group[] = ["Operations", "Schemas and messages", "Other"];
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
type Item = { group: Group; value: Json };
export type Change = {
  kind: "Added" | "Removed" | "Changed";
  group: Group;
  label: string;
  lines: string[];
};

/** Split a spec into the parts a maintainer reasons about. */
function items(document: JsonObject): Map<string, Item> {
  const result = new Map<string, Item>();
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

/** Name an array element so that adding one does not renumber the others. */
function elementKeys(values: Json[]): string[] {
  const keys = values.map((value, index) => {
    if (!isObject(value)) return String(index);
    if (value.name !== undefined && value.in !== undefined) {
      return `${value.in} ${value.name}`;
    }
    if (value.$ref !== undefined) {
      return String(value.$ref).split("/").at(-1) ?? "";
    }
    return value.type === undefined ? String(index) : String(value.type);
  });
  return keys.map((key, index) =>
    keys.indexOf(key) === keys.lastIndexOf(key) ? key : `${key} #${index}`
  );
}
/** One line per leaf value, so a diff reads as fields rather than as JSON. */
function flatten(value: Json, path = "", lines: string[] = []): string[] {
  if (isObject(value) && Object.keys(value).length) {
    for (const [key, item] of Object.entries(value)) {
      const next = path ? `${path}.${key}` : key;
      // `"string"` and `["string"]` mean the same, so nullability is one added line.
      const scalarType = key === "type" && !isObject(item);
      flatten(scalarType ? [item].flat() : item, next, lines);
    }
  } else if (Array.isArray(value) && value.length) {
    const keys = elementKeys(value);
    value.forEach((item, index) => {
      if (isObject(item) || Array.isArray(item)) {
        flatten(item, `${path}[${keys[index]}]`, lines);
      } else lines.push(`${path}[]: ${JSON.stringify(item)}`);
    });
  } else lines.push(`${path || "value"}: ${JSON.stringify(value)}`);
  return lines;
}

/** Differences between two normalized specs, grouped and ordered for reading. */
export function changes(before: JsonObject, after: JsonObject): Change[] {
  const old = items(before);
  const current = items(after);
  const result: Change[] = [];
  for (
    const label of [...new Set([...old.keys(), ...current.keys()])].sort(
      compare,
    )
  ) {
    const was = old.get(label);
    const now = current.get(label);
    if (was && now) {
      if (JSON.stringify(was.value) === JSON.stringify(now.value)) continue;
      const wasLines = new Set(flatten(was.value));
      const nowLines = new Set(flatten(now.value));
      const lines = [
        ...[...wasLines].filter((line) => !nowLines.has(line)).map((line) => ({
          line,
          sign: "-",
        })),
        ...[...nowLines].filter((line) => !wasLines.has(line)).map((line) => ({
          line,
          sign: "+",
        })),
      ].sort((a, b) => compare(a.line.split(": ")[0], b.line.split(": ")[0]))
        .map(({ line, sign }) => `${sign} ${line}`);
      result.push({ kind: "Changed", group: now.group, label, lines });
    } else if (now) {
      result.push({
        kind: "Added",
        group: now.group,
        label,
        lines: flatten(now.value).map((line) => `+ ${line}`),
      });
    } else if (was) {
      result.push({ kind: "Removed", group: was.group, label, lines: [] });
    }
  }
  const kinds = ["Added", "Removed", "Changed"];
  return result.sort((a, b) =>
    GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) ||
    kinds.indexOf(a.kind) - kinds.indexOf(b.kind)
  );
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

/** Make provider text inert inside a code span or fence, with no mention in it. */
function inert(text: string): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replaceAll("`", "'");
  const short = clean.length > MAX_LINE_LENGTH
    ? `${clean.slice(0, MAX_LINE_LENGTH).toWellFormed()}…`
    : clean;
  return short.replaceAll("@", "@​");
}
function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Render the differences as an issue body, or null when there are none. */
export function report(before: Specs, after: Specs): string | null {
  const added = after.versions.filter((v) => !before.versions.includes(v));
  const removed = before.versions.filter((v) => !after.versions.includes(v));
  const sources = [
    {
      name: "HTTP API (OpenAPI)",
      url: OPENAPI_URL,
      found: changes(before.openapi, after.openapi),
    },
    {
      name: "WebSocket API (AsyncAPI)",
      url: ASYNCAPI_URL,
      found: changes(before.asyncapi, after.asyncapi),
    },
  ].filter(({ found }) => found.length);
  if (!added.length && !removed.length && !sources.length) return null;

  let body =
    `Fly's published Sprites API differs from the snapshots in \`sprites/spec/\`. The client targets version \`${SPRITES_API_VERSION}\`.\n${INSTRUCTIONS}`;
  if (added.length || removed.length) {
    body += `\n## API versions\n\n${
      [
        ...added.map((version) => `- Added \`${inert(version)}\``),
        ...removed.map((version) => `- No longer listed \`${inert(version)}\``),
      ].slice(0, 50).join("\n")
    }\n\nSource: ${INDEX_URL}\n`;
  }

  let summaryBytes = 0;
  for (const { name, url, found } of sources) {
    body += `\n## ${name}\n\nSource: ${url}\n`;
    for (const group of GROUPS) {
      const members = found.filter((change) => change.group === group);
      if (!members.length) continue;
      body += `\n### ${group}\n\n`;
      let shown = 0;
      for (const { kind, label } of members) {
        const line = `- ${kind} \`${inert(label)}\`\n`;
        summaryBytes += bytes(line);
        if (summaryBytes > MAX_SUMMARY_BYTES) break;
        body += line;
        shown++;
      }
      if (shown < members.length) {
        body += `- and ${members.length - shown} more\n`;
      }
    }
  }

  const details = sources.flatMap(({ found }) => found)
    .filter(({ lines, kind }) => lines.length || kind === "Changed")
    .sort((a, b) => Number(a.kind === "Added") - Number(b.kind === "Added"));
  let size = bytes(body);
  let hidden = 0;
  const blocks: string[] = [];
  for (const { kind, label, lines } of details) {
    const rest = lines.length - MAX_LINES_PER_ITEM;
    const block = `\n### ${kind} \`${inert(label)}\`\n\n\`\`\`diff\n${
      lines.slice(0, MAX_LINES_PER_ITEM).map(inert).join("\n")
    }\n\`\`\`\n${rest > 0 ? `\n${rest} more lines not shown.\n` : ""}`;
    // Leave room for the heading and the closing note.
    if (size + bytes(block) > MAX_REPORT_BYTES - 500) {
      hidden++;
      continue;
    }
    size += bytes(block);
    blocks.push(block);
  }
  if (details.length) body += `\n## Details\n${blocks.join("")}`;
  if (hidden) {
    body +=
      `\nDetails of ${hidden} more changes do not fit here. Run \`deno task spec:update\` and read the diff.\n`;
  }
  return body;
}

// Sources

export type Fetcher = (url: string) => Promise<Response>;

const fetchPublic: Fetcher = (url) =>
  fetch(url, { signal: AbortSignal.timeout(30_000) });

/** Fetch text, retrying only failures that usually pass on their own. */
async function fetchText(
  url: string,
  fetcher: Fetcher,
  retryMs: number,
): Promise<string> {
  for (let attempt = 1;; attempt++) {
    let problem: string;
    try {
      const response = await fetcher(url);
      if (response.ok) return await response.text();
      await response.body?.cancel();
      problem = `HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) attempt = 3;
    } catch (error) {
      problem = String(error);
    }
    if (attempt >= 3) throw new Error(`Could not fetch ${url}: ${problem}`);
    await new Promise((resolve) => setTimeout(resolve, retryMs * attempt));
  }
}
function parseObject(text: string, source: string): JsonObject {
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not valid JSON.`);
  }
  if (!isObject(value)) throw new Error(`${source} is not a JSON object.`);
  return value;
}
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

async function main(mode: string | undefined): Promise<number> {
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

if (import.meta.main) {
  try {
    Deno.exitCode = await main(Deno.args[0]);
  } catch (error) {
    console.error(
      `Spec check failed: ${error instanceof Error ? error.message : error}`,
    );
    Deno.exitCode = 1;
  }
}
