// SPDX-License-Identifier: MIT
/** Describes the difference between two trees. @module */
import { OutputLimitError, ResultError } from "./errors.ts";
import { Git } from "./git.ts";
import type { Change, ResultRecord } from "./schemas.ts";

/** Flags that make a diff the same on every machine. */
const PLAIN = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"];
const STATUS = new Map<string, Change["status"]>(Object.entries({
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  T: "type-changed",
}));

/** List the paths that differ. */
export async function changesOf(
  git: Git,
  from: string,
  to: string,
): Promise<Change[]> {
  const fields = await git.list(
    ["diff-tree", "-r", "-z", "--name-status", ...PLAIN, from, to],
  );
  const changes: Change[] = [];
  for (let index = 0; index < fields.length;) {
    const status = STATUS.get(fields[index++][0]) ?? "modified";
    const path = fields[index++];
    changes.push(
      status === "renamed"
        ? { path: fields[index++], status, from: path }
        : { path, status },
    );
  }
  return changes;
}

/** The same, with the number of changed lines. */
export async function countedChanges(
  git: Git,
  from: string,
  to: string,
): Promise<ResultRecord["changes"]> {
  const changes = await changesOf(git, from, to);
  const fields = await git.list(
    ["diff-tree", "-r", "-z", "--numstat", ...PLAIN, from, to],
  );
  let index = 0;
  return changes.map((change) => {
    const [insertions, deletions] = fields[index++].split("\t");
    if (change.status === "renamed") index += 2;
    // Git counts no lines in binary files.
    return insertions === "-" ? change : {
      ...change,
      insertions: Number(insertions),
      deletions: Number(deletions),
    };
  });
}

/**
 * Make a patch that `git apply` takes and that survives being stored as text.
 *
 * Git writes a file without NUL bytes as text, whatever its encoding. Bytes
 * that are not UTF-8 would be lost in JSON, so such files are written as binary
 * instead, which is plain ASCII.
 */
export async function patchOf(
  gitDir: string,
  from: string,
  to: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const args = [
    "diff-tree",
    "-r",
    "-p",
    "--binary",
    "--full-index",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...PLAIN,
    from,
    to,
  ];
  const run = async (git: Git) => {
    try {
      return (await git.run(args, { maxBytes })).stdout;
    } catch (error) {
      if (!(error instanceof OutputLimitError)) throw error;
      throw new ResultError(
        `The patch is larger than ${maxBytes} bytes. Raise maxPatchBytes, or fetch the branch with git.`,
      );
    }
  };
  const bytes = await run(Git.isolated(gitDir, signal));
  const text = decode(bytes);
  if (text !== undefined) return text;

  const attributes = `${gitDir}/binary-attributes`;
  await Deno.writeTextFile(attributes, "* -diff\n");
  const binary = decode(
    await run(
      Git.isolated(gitDir, signal, {
        settings: [["core.attributesFile", attributes]],
      }),
    ),
  );
  if (binary === undefined) throw new Error("Git wrote a patch with raw bytes");
  const asText = sections(bytes);
  const asBinary = sections(new TextEncoder().encode(binary));
  const sameFiles = asText.length === asBinary.length &&
    asText.every((section, index) =>
      firstLine(section) === firstLine(asBinary[index])
    );
  return sameFiles
    ? asText.map((section, index) => decode(section) ?? decode(asBinary[index]))
      .join("")
    : binary;
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes);
  } catch {
    return undefined;
  }
}

/** Split a patch before every file. No line of content starts like that. */
function sections(patch: Uint8Array): Uint8Array[] {
  const start = new TextEncoder().encode("\ndiff --git ");
  const found: Uint8Array[] = [];
  let from = 0;
  let at = patch.indexOf(10);
  while (at !== -1) {
    if (start.every((byte, index) => patch[at + index] === byte)) {
      found.push(patch.subarray(from, at + 1));
      from = at + 1;
    }
    at = patch.indexOf(10, at + 1);
  }
  found.push(patch.subarray(from));
  return found;
}

const firstLine = (section: Uint8Array) =>
  new TextDecoder().decode(section.subarray(0, section.indexOf(10)));
