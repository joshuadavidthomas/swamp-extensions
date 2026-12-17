// SPDX-License-Identifier: MIT
/**
 * The code of an agent that runs in a container. The container has the files,
 * and this object does all talking to the Git remote: the start commit goes in
 * as a pack, and the agent's work comes out as one. So nothing in the container
 * has the remote's token or a way to reach it, and the one commit that can be
 * pushed is written here.
 *
 * @module
 */
import { z } from "zod";
import { fetchPack, pushPack } from "./packs.ts";
import { MAX_CHANGED_FILES } from "./protocol.ts";
import { CodeError, type Remote } from "./remote.ts";
import {
  AUTHOR,
  type CodePlace,
  type CodeTarget,
  type CommitResult,
  UNCHANGED,
} from "./workspace.ts";

/** Most that an agent's changes may take as a pack. */
const MAX_PACK_BYTES = 100 * 1_048_576;
/** A stored value may be 2 MB. */
const CHUNK_BYTES = 1_048_576;
const PACK_PREFIX = "pack:";

const CHANGES = { A: "added", M: "modified", D: "deleted", T: "modified" };
const IdSchema = z.string().regex(/^[0-9a-f]{40}$/);
/** What `container/code.ts` says about the agent's files. */
const StagedSchema = z.object({
  tree: IdSchema,
  files: z.array(z.object({
    status: z.enum(["A", "M", "D", "T"]),
    path: z.string(),
  })).max(MAX_CHANGED_FILES),
  count: z.number().int(),
});
const PackedSchema = z.object({ size: z.number().int().positive() });
const ProblemSchema = z.object({ problem: z.string() });

export interface ContainerWorkspaceOptions {
  container: Container;
  kv: DurableObjectStorage["kv"];
  /** Makes sure that the harness's container runs. */
  start: () => Promise<void>;
}

export class ContainerWorkspace implements CodePlace {
  /** Both leave the container's disk and one step's time enough room. */
  readonly limits = { maxBytes: 500 * 1_048_576, timeoutMs: 8 * 60_000 };

  constructor(private readonly options: ContainerWorkspaceOptions) {}

  async clone(
    remote: Remote,
    { operationId, startCommit, branch }: CodeTarget,
  ): Promise<void> {
    await this.options.start();
    const pack = await fetchPack(remote, startCommit);
    const access = branch ? "write" : "read";
    await this.#run(
      ["checkout", operationId, startCommit, branch ?? "review", access],
      pack,
    );
  }

  async commit(
    { operationId, startCommit, branch }: CodeTarget,
    message: string,
  ): Promise<CommitResult> {
    // After a retry the container may be one that was started just now.
    await this.options.start();
    if (!branch) {
      await this.#run(["verify", operationId]);
      return UNCHANGED;
    }
    const limit = String(MAX_CHANGED_FILES);
    const { tree, files, count } = StagedSchema.parse(
      await this.#run(["stage", operationId, startCommit, limit]),
    );
    if (count === 0) return UNCHANGED;
    const { commit, text } = await writeCommit(tree, startCommit, message);
    const { size } = PackedSchema.parse(
      await this.#run(
        ["pack", operationId, startCommit, commit],
        new Blob([text]).stream(),
      ),
    );
    if (size > MAX_PACK_BYTES) {
      throw new CodeError(
        "too_large",
        `The agent's changes take ${
          Math.ceil(size / 1_048_576)
        } MiB as Git packs them, and the limit is ${
          MAX_PACK_BYTES / 1_048_576
        } MiB.`,
      );
    }
    await this.#keepPack(size);
    return {
      changed: true,
      commit,
      changedFiles: files.map(({ path, status }) => ({
        path,
        change: CHANGES[status] as "added" | "modified" | "deleted",
      })),
      changedFileCount: count,
    };
  }

  /** Sends the pack from storage, so this needs no container. */
  async push(
    remote: Remote,
    { startCommit, branch }: CodeTarget,
    commit: string,
  ): Promise<void> {
    const { kv } = this.options;
    const keys = [...kv.list<ArrayBuffer>({ prefix: PACK_PREFIX })]
      .map(([key, chunk]) => ({ key, size: chunk.byteLength }));
    const chunks = keys.values();
    const pack = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const { value } = chunks.next();
        if (!value) return controller.close();
        controller.enqueue(new Uint8Array(kv.get<ArrayBuffer>(value.key)!));
      },
    });
    // Where the branch is now, which the caller has checked.
    const from = await remote.branch(branch!, startCommit);
    await pushPack(remote, {
      branch: branch!,
      from,
      commit,
      pack,
      size: keys.reduce((sum, { size }) => sum + size, 0),
    });
  }

  /** Stop the container, with everything in it. A prompt starts a new one. */
  async release(): Promise<void> {
    const { container } = this.options;
    if (container.running) await container.destroy();
  }

  async clear(): Promise<void> {
    const { kv } = this.options;
    for (const [key] of kv.list({ prefix: PACK_PREFIX })) kv.delete(key);
    await this.release();
  }

  /** Copy the pack here, so a push can be retried without the container. */
  async #keepPack(size: number): Promise<void> {
    const { kv, container } = this.options;
    for (const [key] of kv.list({ prefix: PACK_PREFIX })) kv.delete(key);
    const process = await container.exec(["cat", "/var/lib/code/out.pack"], {
      stderr: "ignore",
    });
    let chunk = new Uint8Array(CHUNK_BYTES);
    let [used, total, index] = [0, 0, 0];
    const store = () => {
      const key = PACK_PREFIX + String(index++).padStart(6, "0");
      kv.put(key, chunk.slice(0, used).buffer);
      used = 0;
    };
    for await (let bytes of process.stdout! as ReadableStream<Uint8Array>) {
      total += bytes.length;
      if (total > size) break;
      while (bytes.length > 0) {
        const part = bytes.subarray(0, CHUNK_BYTES - used);
        chunk.set(part, used);
        used += part.length;
        bytes = bytes.subarray(part.length);
        if (used === CHUNK_BYTES) store();
      }
    }
    if (used > 0) store();
    chunk = new Uint8Array();
    if (total !== size || await process.exitCode !== 0) {
      throw new Error("The container did not give up the whole pack.");
    }
  }

  /** Run one step of `container/code.ts` as root, and return what it says. */
  async #run(args: string[], stdin?: ReadableStream): Promise<unknown> {
    const process = await this.options.container.exec(
      ["node", "/opt/harness/code.ts", ...args],
      { ...(stdin && { stdin }), stdout: "pipe", stderr: "pipe" },
    );
    const { stdout, stderr, exitCode } = await process.output();
    const [out, err] = [stdout, stderr].map((bytes) =>
      new TextDecoder().decode(bytes).trim()
    );
    let result: unknown;
    try {
      result = JSON.parse(out!);
    } catch {
      result = {};
    }
    if (exitCode === 0) return result;
    const problem = ProblemSchema.safeParse(result).data?.problem;
    if (problem === "workspace_lost") {
      throw new CodeError(
        "workspace_lost",
        "The container was lost while the agent worked, so what it did there is gone. Start a new run.",
      );
    }
    throw new Error(
      `The container could not ${args[0]} the code: ${
        (err || problem || `it ended with ${exitCode}`).slice(-500)
      }`,
    );
  }
}

/** Write the one commit that can be pushed: these files, on this parent. */
async function writeCommit(
  tree: string,
  parent: string,
  message: string,
): Promise<{ commit: string; text: string }> {
  const { name, email } = AUTHOR;
  const who = `${name} <${email}> ${Math.floor(Date.now() / 1_000)} +0000`;
  const text =
    `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n\n${message}\n`;
  const bytes = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`commit ${bytes.length}\0`);
  const digest = await crypto.subtle.digest(
    "SHA-1",
    await new Blob([head, bytes]).arrayBuffer(),
  );
  return { commit: new Uint8Array(digest).toHex(), text };
}
