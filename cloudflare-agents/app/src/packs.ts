// SPDX-License-Identifier: MIT
/**
 * The two Git requests that move whole commits: fetch one as a pack, and push
 * one. Packs are streamed, so they can be far larger than the app's memory.
 *
 * @module
 */
import { CodeError, type Remote } from "./remote.ts";

const ZERO_ID = "0".repeat(40);
const AGENT = "agent=swamp-agents";
/** Most of one line of Git's protocol, with its length. */
const MAX_LINE = 65_520;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One line of Git's protocol: its length in four hex digits, then itself. */
const line = (text: string): string => {
  const size = encoder.encode(text).length + 4;
  return size.toString(16).padStart(4, "0") + text;
};
const FLUSH = "0000";

const broken = (): CodeError =>
  new CodeError(
    "failed",
    "The remote's answer ended early, or is not Git's.",
    true,
  );

/** Reads lines of Git's protocol, and the raw bytes that may follow them. */
class Lines {
  #buffer = new Uint8Array();
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(body: ReadableStream<Uint8Array>) {
    this.#reader = body.getReader();
  }

  /** The next bytes, without taking them. Fewer only at the end. */
  async peek(size: number): Promise<Uint8Array> {
    while (this.#buffer.length < size) {
      const { done, value } = await this.#reader.read();
      if (done) break;
      const joined = new Uint8Array(this.#buffer.length + value.length);
      joined.set(this.#buffer);
      joined.set(value, this.#buffer.length);
      this.#buffer = joined;
    }
    return this.#buffer.subarray(0, size);
  }

  async #take(size: number): Promise<Uint8Array> {
    const bytes = await this.peek(size);
    if (bytes.length < size) throw broken();
    this.#buffer = this.#buffer.subarray(size);
    return bytes;
  }

  /** The next line, or null where a list ends. */
  async next(): Promise<Uint8Array | null> {
    const head = decoder.decode(await this.#take(4));
    if (!/^[0-9a-f]{4}$/.test(head)) throw broken();
    const size = parseInt(head, 16);
    if (size === 0) return null;
    if (size < 4 || size > MAX_LINE) throw broken();
    return await this.#take(size - 4);
  }

  /** Whatever comes next, up to the end. */
  async chunk(): Promise<Uint8Array | null> {
    if (this.#buffer.length === 0) await this.peek(1);
    const bytes = this.#buffer;
    this.#buffer = new Uint8Array();
    return bytes.length ? bytes : null;
  }

  cancel(reason?: unknown): Promise<void> {
    return this.#reader.cancel(reason);
  }
}

/** The data in an answer that is split into bands: 1 is data, 3 an error. */
function unbanded(lines: Lines, remote: Remote): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull: async (controller) => {
      const bytes = await lines.next();
      if (!bytes?.length) return controller.close();
      if (bytes[0] === 1) return controller.enqueue(bytes.slice(1));
      if (bytes[0] !== 3) return;
      const text = remote.scrub(decoder.decode(bytes.subarray(1)));
      throw remote.fail(
        new CodeError("failed", `The remote said: ${text}`),
      );
    },
    cancel: (reason) => lines.cancel(reason),
  });
}

/** Fetch one commit without its history, as a pack. */
export async function fetchPack(
  remote: Remote,
  commit: string,
): Promise<ReadableStream<Uint8Array>> {
  const { capabilities } = await remote.advertised();
  if (!capabilities.has("shallow")) {
    throw new CodeError(
      "failed",
      "The remote cannot send a commit without its whole history.",
    );
  }
  const wanted = ["side-band-64k", "ofs-delta", "no-progress"]
    .filter((name) => capabilities.has(name));
  const body = await remote.post(
    "git-upload-pack",
    line(`want ${commit} ${[...wanted, AGENT].join(" ")}\n`) +
      line("deepen 1\n") + FLUSH + line("done\n"),
  );
  const lines = new Lines(body);
  // Which commits have no parents here, and then that we have nothing.
  for (;;) {
    const bytes = await lines.next();
    const text = bytes && decoder.decode(bytes).trim();
    if (text?.startsWith("ERR ")) throw remote.refused(text.slice(4));
    if (text === "NAK") break;
  }
  // Some servers do not use bands even when asked to.
  if (decoder.decode(await lines.peek(4)) !== "PACK") {
    return unbanded(lines, remote);
  }
  return new ReadableStream({
    pull: async (controller) => {
      const bytes = await lines.chunk();
      if (bytes) controller.enqueue(bytes);
      else controller.close();
    },
    cancel: (reason) => lines.cancel(reason),
  });
}

/** What to push: one commit, to one branch. */
export interface Push {
  branch: string;
  /** The branch's commit, or nothing to make a new branch. */
  from: string | undefined;
  commit: string;
  pack: ReadableStream<Uint8Array>;
  /** Bytes in the pack. */
  size: number;
}

/** Move one branch to a new commit. Nothing else can change. */
export async function pushPack(
  remote: Remote,
  { branch, from = ZERO_ID, commit, pack, size }: Push,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const head = encoder.encode(
    line(`${from} ${commit} ${ref}\0report-status ${AGENT}\n`) + FLUSH,
  );
  // With its length, which some servers and proxies insist on.
  const { readable, writable } = new FixedLengthStream(head.length + size);
  const sent = (async () => {
    const writer = writable.getWriter();
    await writer.write(head);
    writer.releaseLock();
    await pack.pipeTo(writable);
  })();
  // The request fails too, and says more.
  sent.catch(() => {});
  let lines = new Lines(await remote.post("git-receive-pack", readable));
  // And some use them although nobody asked.
  if (((await lines.peek(5))[4] ?? 9) < 4) {
    lines = new Lines(unbanded(lines, remote));
  }
  const report: string[] = [];
  for (let bytes; (bytes = await lines.next());) {
    report.push(decoder.decode(bytes).trimEnd());
  }
  const refusal = report.find((each) =>
    each.startsWith("ng ") || /^unpack (?!ok$)/.test(each)
  );
  if (refusal !== undefined) {
    const reason = refusal.replace(`ng ${ref} `, "");
    throw new CodeError(
      "failed",
      `The remote refused the push: ${remote.scrub(reason)}`,
    );
  }
  if (!report.includes(`ok ${ref}`)) throw broken();
}
