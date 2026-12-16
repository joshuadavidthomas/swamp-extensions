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

function redactSecretPath(path: string): string {
  return path
    .replace(/(\/api\/hooks\/[^/\s?#]+)\/[^/\s?#]+/g, "$1/[redacted]")
    .replace(
      /(\/v1\/hooks\/[^/\s?#]+\/[^/\s?#]+)\/[^/\s?#]+/g,
      "$1/[redacted]",
    )
    .replace(/(\/guest)\/[^/\s?#]+/g, "$1/[redacted]");
}

/** Remove userinfo, query parameters, fragments, and T3 secret path tokens from a web URL. */
export function stripUrlCredentials(url: string): string {
  const parsed = URL.parse(url);
  if (parsed && parsed.origin !== "null") {
    return `${parsed.origin}${redactSecretPath(parsed.pathname)}`;
  }
  return redactSecretPath(withoutUserInfo(url).replace(/[?#].*$/, ""));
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

const WEB_URL =
  /\b(?:https?|wss?|ssh|git|postgres(?:ql)?|mysql|redis):\/\/[^\s<>"'`)\]|]+/gi;
const BEARER = /\b(Bearer\s{1,4})[\w.~+/=-]{16,}/gi;
const KNOWN_TOKEN =
  /\b(?:whsec_|gh[oprsu]_|github_pat_|glpat-|xox[a-z]-|sk[-_]|AKIA|eyJ)[\w.+/=-]{12,}/g;
const ASSIGNMENT =
  /((?:password|passwd|secret|token|api[_-]?key)["']?\s{0,4}[:=]\s{0,4}["']?)[^\s"',;&]{8,}/gi;

/**
 * Remove recognizable credentials from prose: URL secrets, bearer tokens,
 * well-known token formats, and `password=` style assignments. It cannot find
 * a secret that looks like an ordinary word.
 */
export function redactText(text: string): string {
  return redactSecretPath(
    text
      .replace(WEB_URL, stripUrlCredentials)
      .replace(BEARER, "$1[redacted]")
      .replace(KNOWN_TOKEN, "[redacted]")
      .replace(ASSIGNMENT, "$1[redacted]"),
  );
}

/** Redact prose, then cut it to a length fit for a summary. */
export function summarize(text: string, limit: number): string {
  const safe = redactText(text).trim();
  return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe;
}
