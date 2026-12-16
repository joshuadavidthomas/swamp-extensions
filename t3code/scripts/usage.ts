// SPDX-License-Identifier: MIT
/**
 * Cuts a snapshot down to what the extension uses, so that a release counts as
 * changed only when something the extension depends on did.
 *
 * Everything a method can send is kept. Of what T3 Code returns, only fields
 * that a method or the webhook handler read are kept, as `exercise.ts` saw them.
 * @module
 */
import {
  child,
  isObject,
  type Json,
  type JsonObject,
} from "../../scripts/spec_report.ts";
import { type Survey, survey } from "./exercise.ts";
import { resolve, simplify } from "./json_schema.ts";
import type { Part, Snapshot } from "./snapshot.ts";

interface Cut {
  reads: ReadonlySet<string>;
  root: JsonObject;
  /** Keep which fields are required. One recorded value cannot tell that. */
  required: boolean;
}

/** Keep the fields below `path` that were read, and what type each has. */
function cut(schema: Json, path: string, options: Cut): Json {
  const { reads, root, required } = options;
  const node = resolve(schema, root);
  const choices = node.anyOf ?? node.oneOf;
  if (Array.isArray(choices)) {
    return simplify({ anyOf: choices.map((item) => cut(item, path, options)) });
  }
  const kept: JsonObject = {};
  // Limits on what T3 Code returns change nothing for its reader.
  for (const key of ["type", "enum", "const"]) {
    if (node[key] !== undefined) kept[key] = node[key];
  }
  if (node.items !== undefined) {
    kept.items = cut(node.items, `${path}[]`, options);
  }
  const fields = Object.entries(child(node, "properties")).filter(([name]) =>
    reads.has(`${path}.${name}`)
  );
  if (fields.length) {
    kept.properties = Object.fromEntries(
      fields.map((
        [name, field],
      ) => [name, cut(field, `${path}.${name}`, options)]),
    );
    if (required && Array.isArray(node.required)) {
      const names = fields.map(([name]) => name);
      kept.required = node.required.filter((name) =>
        names.includes(String(name))
      );
    }
  }
  // Examples call a field with a free name `x`.
  if (isObject(node.additionalProperties) && reads.has(`${path}.x`)) {
    kept.additionalProperties = cut(
      node.additionalProperties,
      `${path}.x`,
      options,
    );
  }
  return kept;
}

/** Cut the parts of one record that describe what T3 Code returned. */
function cutItem(
  part: Part,
  label: string,
  item: JsonObject,
  reads: ReadonlySet<string>,
): Json {
  const trim = (schema: Json, path: string, required = false): Json =>
    cut(schema, path, {
      reads,
      root: isObject(schema) ? schema : {},
      required,
    });
  const field = (key: string, required = false): JsonObject =>
    item[key] === undefined ? {} : { [key]: trim(item[key], key, required) };
  const each = (
    key: string,
    change: (name: string, value: Json) => Json,
  ): JsonObject =>
    item[key] === undefined ? {} : {
      [key]: Object.fromEntries(
        Object.entries(child(item, key))
          .map(([name, value]) => [name, change(name, value)]),
      ),
    };
  switch (part) {
    case "tools":
      if (label === "(workflow webhook)") return trim(item, "");
      return {
        ...item,
        ...field("output", true),
        ...each("recorded", (_, value) => trim(value, "recorded")),
      };
    case "commands":
      return {
        ...item,
        ...each(
          "results",
          (name, result) =>
            isObject(result) && result.json !== undefined
              ? { ...result, json: trim(result.json, `results.${name}.json`) }
              : result,
        ),
      };
    case "api":
      return { ...item, ...field("success", true) };
    case "events":
      return label.startsWith("(")
        ? { ...item, ...field("body") }
        : trim(item, "", true);
  }
}

const surveys = new WeakMap<Snapshot, Promise<Survey>>();
/** Survey a snapshot once, however often it is compared. */
function surveyOnce(snapshot: Snapshot): Promise<Survey> {
  const found = surveys.get(snapshot) ?? survey(snapshot);
  surveys.set(snapshot, found);
  return found;
}

/**
 * Cut two snapshots down to what the extension uses. A field that it copies
 * without asking for it by name counts once the older snapshot has it: losing
 * such a field matters, and gaining one does not.
 */
export async function usedParts(
  before: Snapshot,
  after: Snapshot,
): Promise<[Snapshot, Snapshot]> {
  const used = new Map<string, Set<string>>();
  for (const snapshot of [before, after]) {
    for (const [item, reads] of (await surveyOnce(snapshot)).reads) {
      const paths = used.get(item) ?? new Set();
      for (const [path, named] of reads) {
        if (named || snapshot === before) paths.add(path);
      }
      used.set(item, paths);
    }
  }
  const cutAll = (snapshot: Snapshot, part: Part) =>
    Object.fromEntries(
      Object.entries(snapshot[part]).map(([label, item]) => [
        label,
        isObject(item)
          ? cutItem(part, label, item, used.get(`${part}/${label}`) ?? NOTHING)
          : item,
      ]),
    );
  const cutDown = (snapshot: Snapshot): Snapshot => ({
    release: snapshot.release,
    tools: cutAll(snapshot, "tools"),
    commands: cutAll(snapshot, "commands"),
    api: cutAll(snapshot, "api"),
    events: cutAll(snapshot, "events"),
  });
  return [cutDown(before), cutDown(after)];
}
const NOTHING: ReadonlySet<string> = new Set();
