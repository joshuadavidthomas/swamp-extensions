// SPDX-License-Identifier: MIT
/** Builds prompts, names, and the default review schema. @module */
import { z } from "npm:zod@4";
import { T3CodeError } from "./errors.ts";
import { ReviewSchema } from "./schemas.ts";

/** Longest message T3 Code accepts. */
export const MAX_PROMPT_CHARS = 120_000;

/** Pieces that make up one prompt. */
export interface PromptInput {
  prompt?: string;
  promptFile?: string;
  variables?: Record<string, string | number | boolean>;
  files?: string[];
  extraNotes?: string;
}

/** Reads a text file; injectable for tests. */
export type ReadFile = (path: string) => Promise<string>;

/** Resolve a path against the Swamp repository. */
export function resolvePath(path: string, repoDir = "."): string {
  return /^(\/|[A-Za-z]:[\\/])/.test(path) ? path : `${repoDir}/${path}`;
}

/** Replace `{{name}}` once each; inserted values are never expanded again. */
export function substitute(
  template: string,
  variables?: PromptInput["variables"],
): string {
  if (!variables) return template;
  return template.replace(
    /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g,
    (_match, name: string) => {
      if (Object.hasOwn(variables, name)) return String(variables[name]);
      throw new T3CodeError(`The prompt uses {{${name}}}, which has no value.`);
    },
  );
}

/** Fence text with more backticks than it contains. */
function fence(text: string): string {
  const runs = [...text.matchAll(/`+/g)].map(([run]) => run.length);
  const marks = "`".repeat(Math.max(2, ...runs) + 1);
  return `${marks}\n${text}\n${marks}`;
}

async function readTemplate(
  { prompt, promptFile }: PromptInput,
  read: ReadFile,
): Promise<string> {
  if ((prompt === undefined) === (promptFile === undefined)) {
    throw new T3CodeError("Set exactly one of prompt and promptFile.");
  }
  return prompt ?? await read(promptFile!);
}

/** Combine the template, attached file contents, and notes into one message. */
export async function buildPrompt(
  input: PromptInput,
  repoDir?: string,
  read: ReadFile = Deno.readTextFile,
): Promise<string> {
  const readLocal = (path: string) => read(resolvePath(path, repoDir));
  const body = substitute(
    await readTemplate(input, readLocal),
    input.variables,
  );
  const files = await Promise.all(
    (input.files ?? []).map(async (path) =>
      `## File: ${path}\n\n${fence(await readLocal(path))}`
    ),
  );
  const notes = input.extraNotes ? [`## Notes\n\n${input.extraNotes}`] : [];
  const message = [body, ...files, ...notes].join("\n\n").trim();
  if (message === "") throw new T3CodeError("The prompt is empty.");
  if (message.length > MAX_PROMPT_CHARS) {
    throw new T3CodeError(
      `The prompt has ${message.length} characters; T3 Code accepts ${MAX_PROMPT_CHARS}.`,
    );
  }
  return message;
}

/** Use the first line of a prompt as a thread title. */
export function titleFrom(prompt: string): string {
  const line = prompt.trim().split("\n", 1)[0].trim();
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

/** Turn text into a lowercase name that is safe as a stored data name. */
export function slugify(text: string, maxLength = 64): string {
  const slug = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, "");
  return slug || "untitled";
}

/** JSON Schema for the default review: verdict, summary, and findings. */
export function buildReviewSchema(): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(ReviewSchema);
  return schema;
}
