// SPDX-License-Identifier: MIT
/** Makes text from servers and from Git safe to show. @module */

const MAX_LENGTH = 800;

/**
 * Remove secrets, URL credentials, and control characters, and shorten it.
 * Everything a server or a repository says passes through here before it
 * reaches an error or a log.
 */
export function clean(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.replaceAll(secret, "[redacted]");
    // Git servers know the part of a repo token before `?expires=`.
    const [short] = secret.split("?");
    if (short.length >= 16) result = result.replaceAll(short, "[redacted]");
  }
  result = result.replace(/\/\/[^/\s@]+@/g, "//")
    // deno-lint-ignore no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
  return result.length > MAX_LENGTH
    ? `${result.slice(0, MAX_LENGTH)}...`
    : result;
}

/** Name a few items of a list that can be long. */
export function some(items: readonly string[], most = 10): string {
  const shown = items.slice(0, most).map((item) => JSON.stringify(item));
  const rest = items.length - shown.length;
  return shown.join(", ") + (rest > 0 ? `, and ${rest} more` : "");
}

/** Whether a host name is this machine. */
export function isLoopback(hostname: string): boolean {
  return /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname);
}
