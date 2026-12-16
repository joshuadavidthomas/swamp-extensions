// SPDX-License-Identifier: MIT
/** Method argument checks that hold for every way Swamp calls a method. @module */
import { z } from "npm:zod@4.4.3";
import { type Context, type ResourceData, type Result } from "./core.ts";

type ArgumentModel = {
  globalArguments: z.ZodObject;
  methods: Record<string, {
    arguments: z.ZodObject;
    // Method syntax, so a method may ask for narrower arguments and context.
    execute(args: ResourceData, ctx: Context): Promise<Result>;
  }>;
};

/**
 * Make every method of a model reject arguments it does not declare.
 *
 * Swamp merges global arguments into method arguments before it validates them, so a
 * strict schema would refuse every call. Workflow steps also skip the unknown-input check
 * that `swamp behavior run` makes, so a plain schema would silently drop a misspelled
 * argument. This accepts the global arguments, removes them so a method never receives
 * the token as an argument, and reports anything else.
 *
 * The schema cannot tell a step's `name` from the global `name` it replaced in that merge.
 * The method can, because its context still has the configured value, so a step that sets a
 * global argument to something else is refused when it runs.
 */
export function rejectUnknownArguments(model: ArgumentModel): void {
  const globals = new Set(Object.keys(model.globalArguments.shape));
  for (const method of Object.values(model.methods)) {
    const { arguments: schema, execute } = method;
    const declared = new Set(Object.keys(schema.shape));
    /** Arguments removed from each parsed result, by that result. */
    const removed = new WeakMap<ResourceData, [string, unknown][]>();
    const onlyDeclared = z.check<ResourceData>((payload) => {
      const undeclared = Object.entries(payload.value).filter(([key]) =>
        !declared.has(key)
      );
      const keys = undeclared.map(([key]) => key).filter((key) =>
        !globals.has(key)
      );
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
      removed.set(payload.value, undeclared);
    });
    // This check comes first so the schema's own refinements never see global arguments.
    method.arguments = schema.clone({
      ...schema.def,
      catchall: z.unknown(),
      checks: [onlyDeclared, ...schema.def.checks ?? []],
    }).meta({ ...schema.meta(), additionalProperties: false });
    method.execute = async (args, ctx) => {
      // Report names only: a global argument can be the token.
      const replaced = (removed.get(args) ?? []).filter(([key, value]) =>
        value !== Reflect.get(ctx.globalArgs, key)
      ).map(([key]) => `"${key}"`);
      if (replaced.length) {
        throw new Error(
          `Unrecognized arguments: ${
            replaced.join(", ")
          }. Global arguments are set on the behavior, not on a method.`,
        );
      }
      return await execute(args, ctx);
    };
  }
}
