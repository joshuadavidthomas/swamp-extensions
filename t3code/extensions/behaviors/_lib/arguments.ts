// SPDX-License-Identifier: MIT
/** Method argument checks that hold for every way Swamp calls a method. @module */
import { z } from "npm:zod@4";
import { T3CodeError } from "./errors.ts";
import type { JsonRecord } from "./schemas.ts";

interface ArgumentBehavior {
  globalArguments: z.ZodObject;
  methods: Record<string, {
    arguments: z.ZodObject;
    // deno-lint-ignore no-explicit-any
    execute: (args: any, ctx: any) => Promise<unknown>;
  }>;
}

/** The rest of an upgrade entry for a version that kept its global arguments. */
export const sameArguments = {
  description: "Version bump, no schema changes",
  upgradeAttributes: <T>(old: T): T => old,
};

/**
 * Make every method of a behavior reject arguments it does not declare.
 *
 * Swamp merges global arguments into a method's before it validates them, so a
 * strict schema would refuse every call. Workflow steps also skip the
 * unknown-input check that `swamp behavior run` makes, so a plain schema would
 * silently drop a misspelled argument. This accepts the global arguments,
 * removes them so a method never receives one, and reports anything else.
 *
 * The schema cannot tell a step's `url` from the global `url` it replaced in
 * that merge. The method can, because its context still has the configured
 * value, so a step that sets a global argument is refused when it runs.
 */
export function rejectUnknownArguments(behavior: ArgumentBehavior): void {
  const globals = new Set(Object.keys(behavior.globalArguments.shape));
  for (const method of Object.values(behavior.methods)) {
    const { arguments: schema, execute } = method;
    const declared = new Set(Object.keys(schema.shape));
    /** Values removed from each parsed result, by that result. */
    const removed = new WeakMap<object, JsonRecord>();

    const onlyDeclared = z.check<JsonRecord>((payload) => {
      const undeclared = Object.entries(payload.value)
        .filter(([key]) => !declared.has(key));
      const keys = undeclared.map(([key]) => key)
        .filter((key) => !globals.has(key));
      if (keys.length) {
        payload.issues.push({
          code: "unrecognized_keys",
          keys,
          input: payload.value,
        });
      }
      payload.value = Object.fromEntries(
        Object.entries(payload.value).filter(([key]) => declared.has(key)),
      );
      removed.set(payload.value, Object.fromEntries(undeclared));
    });
    // First, so the schema's own refinements never see global arguments.
    method.arguments = schema.clone({
      ...schema.def,
      catchall: z.unknown(),
      checks: [onlyDeclared, ...schema.def.checks ?? []],
    }).meta({ ...schema.meta(), additionalProperties: false });

    method.execute = async (args, ctx) => {
      // Names only: a global argument can be a token.
      const replaced = Object.entries(removed.get(args) ?? {})
        .filter(([key, value]) => value !== ctx.globalArgs[key])
        .map(([key]) => `"${key}"`);
      if (replaced.length) {
        throw new T3CodeError(
          `Unrecognized arguments: ${replaced.join(", ")}. This method takes ${
            [...declared].join(", ") || "none"
          }. Global arguments are set on the behavior, not on a method.`,
        );
      }
      return await execute(args, ctx);
    };
  }
}
