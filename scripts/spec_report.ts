// SPDX-License-Identifier: MIT
/**
 * Shared by the packages that check a provider's published API against a
 * committed snapshot: normalize both, compare them, and describe the
 * differences as an issue body.
 *
 * `scripts/spec-drift.sh` relies on the exit status: 0 when nothing changed,
 * `DRIFT_EXIT_CODE` when something did, and anything else when the check itself
 * failed and says nothing about the provider.
 * @module
 */

export const DRIFT_EXIT_CODE = 10;
/** GitHub rejects issue bodies over 65,536 characters. */
export const MAX_REPORT_BYTES = 60_000;
const MAX_SUMMARY_BYTES = 25_000;
const MAX_LINES_PER_ITEM = 60;
const MAX_LINE_LENGTH = 300;

export type Json = string | number | boolean | null | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };

export function isObject(value: Json | undefined): value is JsonObject {
  return value instanceof Object && !Array.isArray(value);
}
export function child(value: Json | undefined, key: string): JsonObject {
  const found = isObject(value) ? value[key] : undefined;
  return isObject(found) ? found : {};
}
export function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
export function jsonEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length &&
      a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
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
/** AsyncAPI `headers` is a schema; OpenAPI `headers` maps names to headers. */
function isNameMap(key: string, value: Json): boolean {
  return NAME_MAPS.has(key) &&
    !(key === "headers" && isObject(value) &&
      ("$ref" in value || "properties" in value));
}
function sortSet(items: Json[]): Json[] {
  return items
    .map((item) => ({ item, text: JSON.stringify(item) }))
    .sort((a, b) => compare(a.text, b.text))
    .map(({ item }) => item);
}

/**
 * Whether to leave out a member of the named map, or an element of the array,
 * that the keyword `parent` holds. Array elements have no `name`.
 */
export type Ignore = (
  parent: string,
  item: Json,
  name?: string,
) => boolean;

/** Sort keys and unordered arrays, and drop prose and whatever `ignore` picks. */
export function normalizeSpec(
  value: Json,
  ignore: Ignore = () => false,
): Json {
  const visit = (value: Json, names = false, parent = ""): Json => {
    if (Array.isArray(value)) {
      const items = value.filter((item) => !ignore(parent, item))
        .map((item) => visit(item));
      return SETS.has(parent) ? sortSet(items) : items;
    }
    if (!isObject(value)) return value;
    const result: [string, Json][] = [];
    for (const [key, item] of sortedEntries(value)) {
      if (names) {
        if (!ignore(parent, item, key)) result.push([key, visit(item)]);
      } else if (PROSE.has(key)) {
        continue;
      } else if (LITERALS.has(key)) {
        const literal = sortKeys(item);
        result.push([
          key,
          SETS.has(key) && Array.isArray(literal) ? sortSet(literal) : literal,
        ]);
      } else {
        result.push([key, visit(item, isNameMap(key, item), key)]);
      }
    }
    return Object.fromEntries(result);
  };
  return visit(value);
}

// Comparison

export type Item = { group: string; value: Json };
/** The parts of a spec a maintainer reasons about, by label. */
export type Items = Map<string, Item>;
export type Change = {
  kind: "Added" | "Removed" | "Changed";
  group: string;
  label: string;
  lines: string[];
};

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

/** Differences between two normalized specs, in the order of `groups`. */
export function compareItems(
  old: Items,
  current: Items,
  groups: string[],
): Change[] {
  const result: Change[] = [];
  for (
    const label of [...new Set([...old.keys(), ...current.keys()])].sort(
      compare,
    )
  ) {
    const was = old.get(label);
    const now = current.get(label);
    if (was && now) {
      if (jsonEqual(was.value, now.value)) continue;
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
    groups.indexOf(a.group) - groups.indexOf(b.group) ||
    kinds.indexOf(a.kind) - kinds.indexOf(b.kind)
  );
}

// Report

/** One heading of the report, with the changes found under it. */
export type Section = { name: string; source?: string; found: Change[] };

/** Make provider text inert inside a code span or fence, with no mention in it. */
export function inert(text: string): string {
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

/** Name every change under its group, as far as the summary has room. */
function renderSummary(sections: Section[], groups: string[]): string {
  let body = "";
  let room = MAX_SUMMARY_BYTES;
  const fits = (line: string) => (room -= bytes(line)) >= 0;
  for (const { name, source, found } of sections) {
    body += `\n## ${name}\n`;
    if (source) body += `\nSource: ${source}\n`;
    for (const group of groups) {
      const lines = found.filter((change) => change.group === group)
        .map(({ kind, label }) => `- ${kind} \`${inert(label)}\`\n`);
      if (!lines.length) continue;
      const cut = lines.findIndex((line) => !fits(line));
      const shown = cut < 0 ? lines : lines.slice(0, cut);
      const rest = lines.length - shown.length;
      body += `\n### ${group}\n\n${shown.join("")}`;
      if (rest) body += `- and ${rest} more\n`;
    }
  }
  return body;
}

function renderChange({ kind, label, lines }: Change): string {
  const shown = lines.slice(0, MAX_LINES_PER_ITEM).map(inert).join("\n");
  const rest = lines.length - MAX_LINES_PER_ITEM;
  const note = rest > 0 ? `\n${rest} more lines not shown.\n` : "";
  return `\n### ${kind} \`${
    inert(label)
  }\`\n\n\`\`\`diff\n${shown}\n\`\`\`\n${note}`;
}

/** Show what changed line by line, skipping each change that `room` is too small for. */
function renderDetails(found: Change[], room: number): string {
  const detailRank = (change: Change): number =>
    change.kind === "Added" ? 1 : 0;
  const details = found
    .filter(({ lines, kind }) => lines.length || kind === "Changed")
    .sort((a, b) => detailRank(a) - detailRank(b));
  if (!details.length) return "";
  const blocks = details.map(renderChange).filter((block) => {
    const size = bytes(block);
    if (size > room) return false;
    room -= size;
    return true;
  });
  const hidden = details.length - blocks.length;
  const note = hidden
    ? `\nDetails of ${hidden} more changes do not fit here. Run \`deno task spec:update\` and read the diff.\n`
    : "";
  return `\n## Details\n${blocks.join("")}${note}`;
}

/** Render changes below `intro`, within the size GitHub accepts. */
export function renderReport(
  intro: string,
  sections: Section[],
  groups: string[],
): string {
  const body = intro + renderSummary(sections, groups);
  // Leave room for the heading and the closing note.
  const room = MAX_REPORT_BYTES - 500 - bytes(body);
  return body + renderDetails(sections.flatMap(({ found }) => found), room);
}

// Sources

export type Fetcher = (url: string) => Promise<Response>;

export const fetchPublic: Fetcher = (url) =>
  fetch(url, { signal: AbortSignal.timeout(30_000) });

/** Fetch text, retrying only failures that usually pass on their own. */
export async function fetchText(
  url: string,
  fetcher: Fetcher = fetchPublic,
  retryMs = 2_000,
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
export function parseObject(text: string, source: string): JsonObject {
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not valid JSON.`);
  }
  if (!isObject(value)) throw new Error(`${source} is not a JSON object.`);
  return value;
}

/** Run a check's command line, reporting any failure as a failed check. */
export async function runCheck(
  main: (args: string[]) => Promise<number>,
): Promise<void> {
  try {
    Deno.exitCode = await main(Deno.args);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    // GitHub Actions takes a line that starts with `::` as a command.
    console.error(`Spec check failed: ${problem.replaceAll("::", ": :")}`);
    Deno.exitCode = 1;
  }
}
