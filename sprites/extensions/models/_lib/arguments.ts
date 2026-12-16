// SPDX-License-Identifier: MIT
/** Method argument checks that hold for every way Swamp calls a method. @module */
import { z } from "npm:zod@4.4.3";
import { type ResourceData } from "./core.ts";

type ArgumentModel = {
  globalArguments: z.ZodObject;
  methods: Record<string, { arguments: z.ZodObject }>;
};

/**
 * Make every method of a model reject arguments it does not declare.
 *
 * Swamp merges global arguments into method arguments before it validates them, so a
 * strict schema would refuse every call. Workflow steps also skip the unknown-input check
 * that `swamp behavior run` makes, so a plain schema would silently drop a misspelled
 * argument. This accepts the global arguments, removes them so a method never receives
 * the token as an argument, and reports anything else.
 */
export function rejectUnknownArguments(model: ArgumentModel): void {
  const globals = new Set(Object.keys(model.globalArguments.shape));
  for (const method of Object.values(model.methods)) {
    const schema = method.arguments;
    const declared = new Set(Object.keys(schema.shape));
    const onlyDeclared = z.check<ResourceData>((payload) => {
      const keys = Object.keys(payload.value).filter((key) =>
        !declared.has(key) && !globals.has(key)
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
    });
    // This check comes first so the schema's own refinements never see global arguments.
    method.arguments = schema.clone({
      ...schema.def,
      catchall: z.unknown(),
      checks: [onlyDeclared, ...schema.def.checks ?? []],
    }).meta({ ...schema.meta(), additionalProperties: false });
  }
}
