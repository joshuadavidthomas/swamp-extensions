import { z } from "npm:zod@4";
import type { JsonRecord } from "../runtime.ts";

const RawField = z.union([
  z.string(),
  z.object({ raw: z.string() }).transform((v) => v.raw),
]);

/**
 * The words a date or place was given in. Old data holds a plain string, and new
 * data an object that keeps the words as `raw`.
 */
export function rawOf(stored: JsonRecord[string]): string {
  const parsed = RawField.safeParse(stored);
  return parsed.success ? parsed.data : "";
}

/** Without the keys nobody filled in, as it will be stored. */
export const filled = <T extends JsonRecord>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as T;
