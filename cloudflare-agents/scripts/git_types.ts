// SPDX-License-Identifier: MIT
/** Shapes shared by the Git server and its callers. @module */

/** One change to a tree: text, text with a mode, or a symbolic link. */
export type Entry = string | { text: string; mode: number } | { link: string };
export type Files = Record<string, Entry>;

/** What the next matching request gets in place of a normal answer. */
export type Fault =
  /** The connection closes before Git sees the request. */
  | "drop-request"
  /** Git handles the request, and the reply is lost. */
  | "drop-reply"
  /** No answer ever comes; Git never sees the request. */
  | "hang-request"
  /** Git handles the request, and no answer ever comes. */
  | "hang-reply"
  | "unavailable"
  | "redirect"
  /** An error that repeats the request's credentials. */
  | "echo";

/** One branch, as the server has it. */
export interface Branch {
  commit: string;
  parents: string[];
  /** Paths with their mode and content. */
  files: Record<string, { mode: string; text: string }>;
}

/** One request to a repository. */
export interface Seen {
  method: string;
  path: string;
  authorization?: string;
}
