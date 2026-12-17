// SPDX-License-Identifier: MIT
/** Method argument checks that hold for every way Swamp calls a method. @module */
import { z } from "npm:zod@4";
import { ArtifactsError } from "./errors.ts";
import type { JsonRecord } from "./schemas.ts";

type Methods = Record<string, {
  arguments: z.ZodObject;
  // deno-lint-ignore no-explicit-any
  execute: (args: any, ctx: any) => Promise<unknown>;
}>;

/**
 * Make every method reject arguments it does not declare.
 *
 * Swamp merges global arguments into a method's before it validates them, so a
 * strict schema would refuse every call. Workflow steps also skip the
 * unknown-input check that `swamp behavior run` makes, so a plain schema would
 * silently drop a misspelled argument. The method itself can tell them apart:
 * its context has the configured global arguments. They belong to a type from
 * another package, so they are not listed here.
 */
export function rejectUnknownArguments(methods: Methods): void {
  for (const method of Object.values(methods)) {
    const { arguments: schema, execute } = method;
    const declared = new Set(Object.keys(schema.shape));
    method.arguments = schema.clone({ ...schema.def, catchall: z.unknown() })
      .meta({ ...schema.meta(), additionalProperties: false });

    method.execute = async (
      args: JsonRecord,
      ctx: { globalArgs: JsonRecord },
    ) => {
      const extra = Object.keys(args).filter((key) => !declared.has(key));
      // Names only: a global argument can be a token.
      const unknown = extra.filter((key) => args[key] !== ctx.globalArgs[key])
        .map((key) => `"${key}"`);
      if (unknown.length) {
        throw new ArtifactsError(
          `Unrecognized arguments: ${unknown.join(", ")}. This method takes ${
            [...declared].join(", ") || "none"
          }. Global arguments are set on the behavior, not on a method.`,
        );
      }
      const own = Object.entries(args).filter(([key]) => declared.has(key));
      return await execute(Object.fromEntries(own), ctx);
    };
  }
}
