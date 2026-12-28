import type { JsonRecord } from "../runtime.ts";

/** Without the keys nobody filled in, as it will be stored. */
export function filled<T extends JsonRecord>(value: T): T {
  const out = { ...value };
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) Reflect.deleteProperty(out, key);
  }
  return out;
}
