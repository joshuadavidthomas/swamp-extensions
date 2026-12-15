// SPDX-License-Identifier: MIT
/** Keeps credentials out of stored records. @module */

/**
 * Remove credentials from a clone or web URL. An SSH URL keeps its username,
 * which is part of the address.
 */
export function withoutUserInfo(url: string): string {
  return url
    .replace(/^(https?:\/\/)[^/?#]*@/i, "$1")
    .replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#:@]*):[^/?#]*@/i, "$1@");
}

/** A URL's scheme and host: its path or query may be a credential. */
export function originOf(url: string): string | null {
  const parsed = URL.parse(url);
  return parsed && parsed.origin !== "null" ? parsed.origin : null;
}

/** Remove userinfo, query parameters, fragments, and T3 secret path tokens from a web URL. */
export function stripUrlCredentials(url: string): string {
  const redactPath = (path: string) =>
    path
      .replace(/^(\/api\/hooks\/[^/]+)\/[^/]+/, "$1/[redacted]")
      .replace(/^(\/guest)\/[^/]+/, "$1/[redacted]");
  const parsed = URL.parse(url);
  if (parsed && parsed.origin !== "null") {
    return `${parsed.origin}${redactPath(parsed.pathname)}`;
  }
  return withoutUserInfo(url).replace(/[?#].*$/, "");
}

/** Where a setting's value comes from, named without the value itself. */
export type ValueSource = "stored" | "missing" | "variable" | "literal";

/** Say where a setting's value comes from. */
export function sourceOf(value: string | { stored: boolean }): ValueSource {
  if (typeof value !== "string") return value.stored ? "stored" : "missing";
  return /\$\{[^}]+\}/.test(value) ? "variable" : "literal";
}

/** Describe each named setting by where its value comes from. */
export function sourcesOf(
  values: Record<string, string | { stored: boolean }> = {},
): Record<string, ValueSource> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, sourceOf(value)]),
  );
}
