// SPDX-License-Identifier: MIT
/** Validates what T3 Code returns. @module */
import type { z } from "npm:zod@4";
import type { JsonValue } from "./schemas.ts";

type Path = PropertyKey[];
type Reply = JsonValue | undefined;

function valueAt(reply: Reply, path: Path): Reply {
  return path.reduce<Reply>(
    (found, key) => found instanceof Object ? Reflect.get(found, key) : found,
    reply,
  );
}

/** Copy a reply without the fields at the given paths. */
function without(reply: Reply, paths: Path[]): Reply {
  if (!paths.length || !(reply instanceof Object)) return reply;
  const below = (key: PropertyKey) =>
    paths.filter(([first]) => first === key).map(([, ...rest]) => rest);
  if (Array.isArray(reply)) {
    return reply.map((item, index) => without(item, below(index)) ?? null);
  }
  return Object.fromEntries(
    Object.entries(reply)
      .filter(([key]) => below(key).every((rest) => rest.length))
      .map(([key, item]) => [key, without(item, below(key))]),
  );
}

/**
 * Validate a reply. T3 Code writes an optional field it has no value for either
 * by leaving it out or as null, so a null that the schema refuses counts as a
 * field left out.
 */
export function parseReply<S extends z.ZodType>(
  schema: S,
  reply: Reply,
): z.ZodSafeParseResult<z.output<S>> {
  const parsed = schema.safeParse(reply);
  if (parsed.success) return parsed;
  const empty = parsed.error.issues.map(({ path }) => path)
    .filter((path) =>
      // An item of a list cannot be left out.
      path.length && !Number.isInteger(path.at(-1)) &&
      valueAt(reply, path) === null
    );
  if (!empty.length) return parsed;
  const retried = schema.safeParse(without(reply, empty));
  // The first problem names what T3 Code sent.
  return retried.success ? retried : parsed;
}
