import { z } from "npm:zod@4";
import type { JsonRecord, JsonValue } from "../runtime.ts";

const RawField = z.union([
  z.string(),
  z.object({ raw: z.string() }).transform((v) => v.raw),
]);

/**
 * The words a date or place was given in. Old data holds a plain string, and new
 * data an object that keeps the words as `raw`.
 */
export function rawOf(stored: JsonValue | undefined): string {
  const parsed = RawField.safeParse(stored);
  return parsed.success ? parsed.data : "";
}

/** Without the keys nobody filled in, as it will be stored. */
export function filled<T extends JsonRecord>(value: T): T {
  const out = { ...value };
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) Reflect.deleteProperty(out, key);
  }
  return out;
}
