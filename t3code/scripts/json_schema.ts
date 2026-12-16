// SPDX-License-Identifier: MIT
/**
 * The little JSON Schema that checking T3 Code needs: describe a value, build
 * values that fit a schema, and say how a value breaks one.
 * @module
 */
import { z } from "npm:zod@4";
import {
  child,
  isObject,
  type Json,
  type JsonObject,
} from "../../scripts/spec_report.ts";

/** A schema uses something this module cannot handle, so nothing can be said. */
export class SchemaError extends Error {}

function unique(values: Json[]): Json[] {
  const seen = new Map(values.map((value) => [JSON.stringify(value), value]));
  return [...seen.values()];
}

const SCALARS = new Map<Json, z.ZodType>([
  ["string", z.string()],
  ["number", z.number()],
  ["boolean", z.boolean()],
]);
const scalarType = (value: Json): Json =>
  [...SCALARS].find(([, scalar]) => scalar.safeParse(value).success)![0];

/** Describe the shape of one value. Numbers are not told apart from integers. */
export function infer(value: Json): JsonObject {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    const items = unique(value.map(infer));
    if (!items.length) return { type: "array" };
    return {
      type: "array",
      items: items.length === 1 ? items[0] : { anyOf: items },
    };
  }
  if (!isObject(value)) return { type: scalarType(value) };
  return {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, infer(item)]),
    ),
    required: Object.keys(value).sort(),
  };
}

const list = (value: Json | undefined): Json[] =>
  Array.isArray(value) ? value : [];
const typesOf = (schema: JsonObject): Json[] =>
  schema.type === undefined ? [] : [schema.type].flat();

const isNull = (schema: Json): boolean =>
  isObject(schema) && schema.type === "null" &&
  Object.keys(schema).length === 1;
/** How Effect writes the numbers that JSON has no literal for. */
const isNonFinite = (schema: Json): boolean =>
  isObject(schema) && list(schema.enum).length === 3 &&
  list(schema.enum).includes("NaN");
const SAFE_INTEGER = [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];

/**
 * Rewrite a schema in fewer words with the same meaning for this check, so that
 * a difference reads as what changed: nullable values become a list of types,
 * and limits and allowances that every schema carries are dropped.
 */
export function simplify(schema: Json): Json {
  if (!isObject(schema)) return schema;
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (
      (key === "maximum" || key === "minimum") &&
      SAFE_INTEGER.includes(Number(value))
    ) continue;
    if (key === "properties" || key === "$defs") {
      result[key] = Object.fromEntries(
        Object.entries(isObject(value) ? value : {}).map((
          [name, item],
        ) => [name, simplify(item)]),
      );
    } else if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      result[key] = unique(list(value).map(simplify));
    } else if (
      key === "items" || key === "additionalProperties" || key === "not"
    ) {
      result[key] = simplify(value);
    } else result[key] = value;
  }
  if (!result.anyOf) return result;
  const { anyOf, ...rest } = result;
  const choices = list(anyOf).filter((item) => !isNonFinite(item));
  const [choice, ...others] = choices.filter((item) => !isNull(item));
  const nullable = choices.some(isNull);
  if (!isObject(choice) || others.length) return { ...rest, anyOf: choices };
  if (!nullable) return { ...rest, ...choice };
  // Nullability can only join a type; any value at all already allows null.
  if (choice.type === undefined) {
    return Object.keys(choice).length
      ? { ...rest, anyOf: choices }
      : { ...rest };
  }
  const joined: JsonObject = {
    ...rest,
    ...choice,
    type: [...typesOf(choice), "null"],
  };
  if (choice.enum !== undefined) joined.enum = [...list(choice.enum), null];
  return joined;
}

/** Keywords that hold definitions or notes, and limit no value. */
const ANNOTATIONS = new Set([
  "$comment",
  "$defs",
  "$schema",
  "default",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "sensitive",
  "title",
  "writeOnly",
]);
const KEYWORDS = new Set([
  "$ref",
  "additionalProperties",
  "allOf",
  "anyOf",
  "const",
  "contentEncoding",
  "enum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "items",
  "maxItems",
  "maxLength",
  "maxProperties",
  "maximum",
  "minItems",
  "minLength",
  "minimum",
  "not",
  "oneOf",
  "pattern",
  "prefixItems",
  "properties",
  "propertyNames",
  "required",
  "type",
  "uniqueItems",
]);

/** Follow a local `$ref`, and refuse keywords this module would overlook. */
function resolve(
  schema: Json | undefined,
  root: JsonObject,
): JsonObject {
  if (!isObject(schema)) return schema === false ? { not: {} } : {};
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) {
      throw new SchemaError(
        `JSON Schema keyword ${key} is not supported here.`,
      );
    }
  }
  if (schema.$ref === undefined) return schema;
  const name = String(schema.$ref).match(/^#\/\$defs\/(.+)$/)?.[1] ?? "";
  const target = child(root, "$defs")[
    decodeURIComponent(name).replaceAll("~1", "/").replaceAll("~0", "~")
  ];
  if (!isObject(target)) {
    throw new SchemaError(`Cannot resolve ${schema.$ref}.`);
  }
  return resolve(target, root);
}

// Examples

/** Text for fields whose limits T3 Code checks but leaves out of its schemas. */
const BY_NAME = new Map([
  ["sinceDay", "2026-12-01"],
  ["untilDay", "2026-12-01"],
  ["timeZone", "America/New_York"],
]);
/** Text for the formats and patterns that the checked schemas use. */
const FORMATTED = new Map([
  ["date", "2026-12-01"],
  ["date-time", "2026-12-01T00:00:00.000Z"],
  ["uri", "https://example.com/x"],
  ["base64", "AAAAAAAA"],
]);
const TEXTS = [
  "x",
  "2026-12-01",
  "2026-12-01T00:00:00.000Z",
  "https://example.com/x",
  "09:00",
  "UTC",
  "AAAA",
  "0123456789abcdef0123456789abcdef",
  "#0a0a0a",
  "body.x",
];

function exampleText(schema: JsonObject, name: string): Json[] {
  const fixed = BY_NAME.get(name) ?? FORMATTED.get(String(schema.format));
  const patterns = [schema, ...list(schema.allOf)].flatMap((part) =>
    isObject(part) && part.pattern !== undefined ? [String(part.pattern)] : []
  );
  const fits = (text: string) =>
    patterns.every((pattern) => new RegExp(pattern, "u").test(text));
  const text = [fixed, ...TEXTS].find((text) =>
    text !== undefined && fits(text)
  );
  if (text === undefined) {
    throw new SchemaError(`No example text matches ${patterns.join(" and ")}.`);
  }
  return [text.padEnd(Number(schema.minLength ?? 0), "x")];
}
function exampleNumbers(schema: JsonObject): Json[] {
  const least = schema.minimum ??
    (schema.exclusiveMinimum === undefined
      ? undefined
      : Number(schema.exclusiveMinimum) + 1);
  const most = schema.maximum;
  return unique([least ?? (most === undefined ? 1 : most), most ?? least ?? 1]);
}

/**
 * Values that fit a schema: one with only required fields, and enough others
 * to use every field, choice and limit at least once. A schema that takes
 * anything says nothing to make an example from, so it gives none.
 */
export function examples(
  schema: Json,
  root: JsonObject = isObject(schema) ? schema : {},
  depth = 0,
  name = "",
): Json[] {
  const node = resolve(schema, root);
  if (depth > 12) return [];
  if (node.const !== undefined) return [node.const];
  if (node.enum !== undefined) return list(node.enum);
  const choices = [...list(node.anyOf), ...list(node.oneOf)];
  if (choices.length) {
    return unique(
      choices.flatMap((item) => examples(item, root, depth + 1, name)),
    );
  }
  return typesOf(node).flatMap((type): Json[] => {
    switch (type) {
      case "null":
        return [null];
      case "boolean":
        return [true, false];
      case "string":
        return exampleText(node, name);
      case "integer":
      case "number":
        return exampleNumbers(node);
      case "array":
        return exampleArrays(node, root, depth);
      case "object":
        return exampleObjects(node, root, depth);
    }
    throw new SchemaError(`Unknown JSON Schema type ${type}.`);
  });
}
function exampleArrays(
  node: JsonObject,
  root: JsonObject,
  depth: number,
): Json[] {
  if (node.prefixItems !== undefined) {
    return [
      list(node.prefixItems).map((item) =>
        examples(item, root, depth + 1)[0] ?? {}
      ),
    ];
  }
  const least = Number(node.minItems ?? 0);
  const items = examples(node.items ?? {}, root, depth + 1);
  const filled = items.map((item) => Array(Math.max(1, least)).fill(item));
  return least && filled.length ? filled : [[], ...filled];
}
function exampleObjects(
  node: JsonObject,
  root: JsonObject,
  depth: number,
): Json[] {
  const required = list(node.required).map(String);
  const fields = new Map(
    Object.entries(child(node, "properties")).map(([name, field]) => [
      name,
      examples(field, root, depth + 1, name),
    ]),
  );
  const minimal: JsonObject = Object.fromEntries(
    required.map((name) => {
      const [value = {}] = fields.get(name) ?? [];
      return [name, value];
    }),
  );
  const found: Json[] = [minimal];
  for (const [name, values] of fields) {
    for (const value of values) found.push({ ...minimal, [name]: value });
  }
  if (isObject(node.additionalProperties)) {
    for (const value of examples(node.additionalProperties, root, depth + 1)) {
      found.push({ ...minimal, x: value });
    }
  }
  return unique(found);
}

// Validation

function typeMatches(type: Json, value: Json): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    case "integer":
      return Number.isInteger(value);
  }
  return SCALARS.get(type)?.safeParse(value).success ?? false;
}
const same = (a: Json, b: Json): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** How a value breaks the limits a schema sets on its size. */
function limitProblems(node: JsonObject, value: Json): string[] {
  const found: string[] = [];
  const limit = (
    key: string,
    broken: (limit: number) => boolean,
    problem: string,
    unit = "",
  ) => {
    const set = node[key];
    if (set !== undefined && broken(Number(set))) {
      found.push(`${problem} ${set}${unit}`);
    }
  };
  const number = z.number().safeParse(value).data;
  if (number !== undefined) {
    limit("minimum", (least) => number < least, "is under");
    limit("exclusiveMinimum", (least) => number <= least, "is not over");
    limit("maximum", (most) => number > most, "is over");
    limit("exclusiveMaximum", (most) => number >= most, "is not under");
  }
  const text = z.string().safeParse(value).data;
  if (text !== undefined) {
    limit("minLength", (least) => text.length < least, "is shorter than");
    limit("maxLength", (most) => text.length > most, "is longer than");
    const { pattern } = node;
    if (
      pattern !== undefined && !new RegExp(String(pattern), "u").test(text)
    ) found.push(`does not match ${pattern}`);
  }
  if (Array.isArray(value)) {
    const { length } = value;
    limit("minItems", (least) => length < least, "has under", " items");
    limit("maxItems", (most) => length > most, "has over", " items");
  }
  if (isObject(value)) {
    const { length } = Object.keys(value);
    limit("maxProperties", (most) => length > most, "has over", " fields");
  }
  return found;
}

/** Says how a part of a value breaks its own schema. */
type Check = (schema: Json, value: Json, path: string) => string[];

/** How the value as a whole breaks the choices a schema lists. */
function choiceProblems(
  node: JsonObject,
  value: Json,
  path: string,
  check: Check,
): string[] {
  const unmet = [node.anyOf, node.oneOf].flatMap((choices) => {
    if (choices === undefined) return [];
    const results = list(choices).map((choice) => check(choice, value, path));
    // The closest choice explains the mismatch best.
    return results.every((result) => result.length)
      ? results.sort((a, b) => a.length - b.length)[0]
      : [];
  });
  const parts = list(node.allOf).flatMap((part) => check(part, value, path));
  return [...unmet, ...parts];
}

function itemProblems(
  node: JsonObject,
  items: Json[],
  path: string,
  check: Check,
): string[] {
  const first = list(node.prefixItems);
  return items.flatMap((item, index) => {
    const part = first[index] ?? node.items;
    return part === undefined ? [] : check(part, item, `${path}[${index}]`);
  });
}

function fieldProblems(
  node: JsonObject,
  value: JsonObject,
  path: string,
  check: Check,
  optionalNulls: boolean,
): string[] {
  const required = list(node.required).map(String);
  const fields = child(node, "properties");
  const others = node.additionalProperties;
  const closed = others === false || Object.keys(fields).length > 0;
  const missing = required.filter((name) => !(name in value))
    .map((name) => `${path || "value"}: has no ${name}`);
  const wrong = Object.entries(value).flatMap(([name, item]) => {
    const next = path ? `${path}.${name}` : name;
    if (name in fields) {
      const omitted = optionalNulls && item === null &&
        !required.includes(name);
      return omitted ? [] : check(fields[name], item, next);
    }
    if (isObject(others)) return check(others, item, next);
    return closed ? [`${next}: is not a known field`] : [];
  });
  return [...missing, ...wrong];
}

/**
 * How a value breaks a schema, as `path: problem` lines.
 *
 * T3 Code refuses fields it does not know, or drops them, although the schemas
 * it lists allow others. An undeclared field is therefore a problem unless the
 * schema names no fields at all or describes the others.
 *
 * T3 Code also takes null for any optional tool argument without listing it;
 * `optionalNulls` allows that.
 */
export function problems(
  schema: Json,
  value: Json,
  { optionalNulls = false, root = isObject(schema) ? schema : {}, path = "" }: {
    optionalNulls?: boolean;
    root?: JsonObject;
    path?: string;
  } = {},
): string[] {
  const node = resolve(schema, root);
  const at = path || "value";
  const check: Check = (part, item, path) =>
    problems(part, item, { optionalNulls, root, path });

  const types = typesOf(node);
  if (types.length && !types.some((type) => typeMatches(type, value))) {
    return [`${at}: is not ${types.join(" or ")}`];
  }
  const own: string[] = [];
  if (node.const !== undefined && !same(node.const, value)) {
    own.push(`is not ${JSON.stringify(node.const)}`);
  }
  if (
    node.enum !== undefined &&
    !list(node.enum).some((item) => same(item, value))
  ) {
    own.push(`is ${JSON.stringify(value)}, not one of the listed values`);
  }
  if (isObject(node.not) && !check(node.not, value, path).length) {
    own.push("is a value the schema excludes");
  }
  own.push(...limitProblems(node, value));
  return [
    ...own.map((problem) => `${at}: ${problem}`),
    ...choiceProblems(node, value, path, check),
    ...(Array.isArray(value) ? itemProblems(node, value, path, check) : []),
    ...(isObject(value)
      ? fieldProblems(node, value, path, check, optionalNulls)
      : []),
  ];
}
