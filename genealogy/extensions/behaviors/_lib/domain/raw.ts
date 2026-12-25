/**
 * The words a date or place was given in. Old data holds a plain string, and new
 * data an object that keeps the words as `raw`.
 */
export function rawOf(stored: unknown): string {
  if (typeof stored === "string") return stored;
  const raw = (stored as { raw?: unknown } | null | undefined)?.raw;
  return typeof raw === "string" ? raw : "";
}

/** Without the keys nobody filled in, as it will be stored. */
export const filled = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as T;
