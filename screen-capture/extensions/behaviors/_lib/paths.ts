// SPDX-License-Identifier: MIT
/** Path settings that may start with `~/`. @module */

/** Replace a leading `~/` with the home directory. */
export function expandHome(path: string): string {
  if (path !== "~" && !path.startsWith("~/")) return path;
  const home = Deno.env.get("HOME");
  if (!home) return path;
  return path === "~" ? home : `${home}${path.slice(1)}`;
}
