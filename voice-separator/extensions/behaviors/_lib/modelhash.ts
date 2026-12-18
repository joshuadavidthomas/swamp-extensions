// SPDX-License-Identifier: MIT
/**
 * Pins a model directory by hash. The pin is the SHA-256 of a manifest with
 * one line per file, `<sha256 of the file>  <path relative to the directory>`,
 * sorted by path, each line ending in a newline. Hidden files and folders
 * (names that start with a dot) are left out: they hold download bookkeeping,
 * not model weights. `shasum -a 256` over the other files in the same order
 * prints the same lines. @module
 */
import { createHash } from "node:crypto";
import { SeparatorError } from "./errors.ts";

/** One file's hash. */
export interface FileHash {
  path: string;
  sha256: string;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const file = await Deno.open(path, { read: true });
  try {
    const buffer = new Uint8Array(1 << 20);
    for (;;) {
      const n = await file.read(buffer);
      if (n === null) break;
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    file.close();
  }
  return hash.digest("hex");
}

async function walk(
  root: string,
  relative: string,
  out: string[],
): Promise<void> {
  const directory = relative ? `${root}/${relative}` : root;
  for await (const entry of Deno.readDir(directory)) {
    if (entry.name.startsWith(".")) continue;
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory) await walk(root, path, out);
    else if (entry.isFile) out.push(path);
    else if (entry.isSymlink) {
      const target = await Deno.stat(`${root}/${path}`);
      if (target.isDirectory) {
        throw new SeparatorError(
          `The model directory holds a symlink to a directory (${path}); pin real files.`,
        );
      }
      out.push(path);
    }
  }
}

/** Hash every file under `dir` (or the one file at `dir`). */
export async function hashModel(dir: string): Promise<FileHash[]> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(dir);
  } catch (cause) {
    throw new SeparatorError(
      `Cannot read the model at ${dir}: ${
        cause instanceof Error ? cause.message : cause
      }`,
    );
  }
  const relative: string[] = [];
  let root = dir;
  if (info.isDirectory) await walk(dir, "", relative);
  else {
    root = dir.slice(0, Math.max(0, dir.lastIndexOf("/"))) || ".";
    relative.push(dir.slice(dir.lastIndexOf("/") + 1));
  }
  // Code point order, so the manifest is the same on every machine.
  relative.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!relative.length) {
    throw new SeparatorError(`The model directory ${dir} holds no files.`);
  }
  const files: FileHash[] = [];
  for (const path of relative) {
    files.push({ path, sha256: await hashFile(`${root}/${path}`) });
  }
  return files;
}

/** The manifest text whose hash is the model's pin. */
export function manifestText(files: FileHash[]): string {
  return files.map(({ path, sha256 }) => `${sha256}  ${path}\n`).join("");
}

/** The pin for a model directory. */
export async function pinModel(dir: string): Promise<string> {
  const text = manifestText(await hashModel(dir));
  return createHash("sha256").update(text).digest("hex");
}
