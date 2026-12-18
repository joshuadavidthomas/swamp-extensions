// SPDX-License-Identifier: MIT
/**
 * The Git remote a caller names, and every request the app makes to it. The
 * remote's token exists only here: it goes into one header, so Git's own
 * configuration, errors, and files never have it.
 *
 * @module
 */
import type { CodeSource, Failure } from "./protocol.ts";

const MAX_REFS_BYTES = 8 * 1_048_576;
const MAX_MESSAGE_LENGTH = 500;

/** Why work with a remote failed, in words that are safe to send and store. */
export class CodeError extends Error {
  constructor(
    readonly reason: Failure["reason"],
    message: string,
    /** Whether trying again soon may help. */
    readonly transient = false,
  ) {
    super(message);
  }
}

/**
 * Say why an address is not one the app may call, if it is not. Workers cannot
 * reach private networks; names and addresses that point into one are refused
 * here too, so the app never depends on that alone.
 */
export function remoteProblem(
  remote: string,
  allowLocal: boolean,
): string | undefined {
  const url = URL.parse(remote);
  if (!url) return "it is not a URL";
  if (url.username || url.password) return "it contains credentials";
  if (url.search || url.hash) return "it has a query or a fragment";
  if (url.pathname === "/") return "it names no repository";
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (allowLocal && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(host)) {
    return undefined;
  }
  if (url.protocol !== "https:") return "it is not an https URL";
  if (/^\[|^[\d.]+$/.test(host)) return "its host is an IP address";
  if (
    !host.includes(".") ||
    /\.(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(host)
  ) return "its host is not a public name";
  return undefined;
}

/** Every way the token can appear in text, the longest first. */
function spellings(token: string): string[] {
  return [
    token,
    encodeURIComponent(token),
    JSON.stringify(token).slice(1, -1),
    btoa(token).replace(/=+$/, ""),
    btoa(`x-access-token:${token}`).replace(/=+$/, ""),
  ].sort((a, b) => b.length - a.length);
}

/** Make someone else's words fit for a message: no token, one short line. */
export function scrub(text: string, token: string): string {
  return spellings(token)
    .reduce((clean, secret) => clean.replaceAll(secret, "[redacted]"), text)
    .replace(/\p{Cc}+/gu, " ").trim()
    .slice(0, MAX_MESSAGE_LENGTH);
}

type Scheme = "Basic" | "Bearer";
type Service = "git-upload-pack" | "git-receive-pack";

export interface RemoteOptions extends Pick<CodeSource, "remote" | "token"> {
  signal: AbortSignal;
  /** Most that one answer may have. */
  maxBytes: number;
  /** Limit for one request with its answer. */
  timeoutMs: number;
}

/** What a remote says about itself. */
interface Advertisement {
  /** Every ref, by full name. */
  refs: Map<string, string>;
  /** What its server can do. */
  capabilities: Set<string>;
}

/** One step's connection to a remote. */
export class Remote {
  readonly url: string;
  /** The first thing that went wrong; Git's own error says less. */
  problem?: CodeError;
  /** GitHub takes only Basic, and some servers take only Bearer. */
  #scheme: Scheme = "Basic";

  constructor(private readonly options: RemoteOptions) {
    this.url = options.remote.replace(/\/+$/, "");
  }

  /** The `fetch` for the Git client. */
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const { headers } = new Request(url, { headers: init.headers });
    if (init.method === "POST") {
      const body = await new Response(init.body).arrayBuffer();
      return await this.#send(url, { method: "POST", headers, body });
    }
    const response = await this.#send(url, { headers });
    if (url !== this.#refsUrl("git-upload-pack")) return response;
    const refs = new Uint8Array(await response.arrayBuffer());
    if (parseRefs(refs).size === 0) throw this.fail(notFound());
    return new Response(withHead(refs), { headers: response.headers });
  };

  /** Every ref the remote has, by full name, and what its server can do. */
  async advertised(): Promise<Advertisement> {
    const service = "git-upload-pack";
    const response = await this.#send(this.#refsUrl(service), {});
    const body = new Uint8Array(await response.arrayBuffer());
    if (!new TextDecoder().decode(body).includes(`# service=${service}`)) {
      throw this.fail(
        new CodeError("failed", "The remote did not answer as a Git server."),
      );
    }
    const [, list = ""] = /\0([^\n]*)/.exec(new TextDecoder().decode(body)) ??
      [];
    return { refs: parseRefs(body), capabilities: new Set(list.split(" ")) };
  }

  /**
   * The commit a branch has, or nothing if there is no such branch. Refuses one
   * that has another commit than these: someone else's work is there.
   */
  async branch(
    name: string,
    ...expected: (string | undefined)[]
  ): Promise<string | undefined> {
    const current = (await this.advertised()).refs.get(`refs/heads/${name}`);
    if (!current || expected.includes(current)) return current;
    throw new CodeError(
      "branch_exists",
      `The branch ${name} already exists at ${current}, which this run did not make. It is left as it is.`,
    );
  }

  /** Send one of Git's two requests, and return what the remote answers. */
  async post(
    service: Service,
    body: string | ReadableStream<Uint8Array>,
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.#send(`${this.url}/${service}`, {
      method: "POST",
      headers: {
        "Content-Type": `application/x-${service}-request`,
        Accept: `application/x-${service}-result`,
      },
      body,
    });
    return response.body ?? new Blob([]).stream();
  }

  scrub(text: string): string {
    return scrub(text, this.options.token);
  }

  #refsUrl(service: Service): string {
    return `${this.url}/info/refs?service=${service}`;
  }

  /** Remember what went wrong: Git's own error will say less. */
  fail(problem: CodeError): CodeError {
    this.problem ??= problem;
    return problem;
  }

  async #send(url: string, init: RequestInit): Promise<Response> {
    const isRefs = url === this.#refsUrl("git-upload-pack") ||
      url === this.#refsUrl("git-receive-pack");
    if (
      !isRefs && url !== `${this.url}/git-upload-pack` &&
      url !== `${this.url}/git-receive-pack`
    ) {
      throw this.fail(
        new CodeError("failed", "Git asked for an unexpected address."),
      );
    }
    let response = await this.#request(url, init);
    if (response.status === 401 && isRefs && this.#scheme === "Basic") {
      await response.body?.cancel();
      this.#scheme = "Bearer";
      response = await this.#request(url, init);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw this.fail(problemOf(response.status));
    }
    return isRefs
      ? this.#limited(response, MAX_REFS_BYTES, "The remote's list of branches")
      : this.#limited(
        response,
        this.options.maxBytes,
        "The commit, as Git packs it,",
      );
  }

  async #request(url: string, init: RequestInit): Promise<Response> {
    const { token, signal } = this.options;
    const headers = new Headers(init.headers);
    headers.set(
      "Authorization",
      this.#scheme === "Bearer"
        ? `Bearer ${token}`
        : `Basic ${btoa(`x-access-token:${token}`)}`,
    );
    try {
      return await fetch(url, {
        ...init,
        headers,
        // Following one would send the token wherever it points.
        redirect: "manual",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(this.options.timeoutMs),
        ]),
      });
    } catch (error) {
      throw this.fail(this.#unreachable(error));
    }
  }

  #unreachable(cause: unknown): CodeError {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return new CodeError(
      "failed",
      `The remote could not be reached: ${this.scrub(detail)}`,
      true,
    );
  }

  /** What a refusal in the remote's own words comes down to. */
  refused(refusal: string): CodeError {
    return /not our ref|unadvertised/i.test(refusal)
      ? notFound()
      : new CodeError("failed", `The remote said: ${this.scrub(refusal)}`);
  }

  /** The same response, with a body that fails once it is too long. */
  #limited(
    { status, headers, body }: Response,
    limit: number,
    what: string,
  ): Response {
    if (!body) return new Response(null, { status, headers });
    const reader = body.getReader();
    let size = 0;
    const limited = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (error) {
          return controller.error(this.fail(this.#unreachable(error)));
        }
        if (chunk.done) return controller.close();
        const refusal = size === 0 && refusalIn(chunk.value);
        if (refusal) {
          return controller.error(this.fail(this.refused(refusal)));
        }
        size += chunk.value.byteLength;
        if (size <= limit) return controller.enqueue(chunk.value);
        controller.error(this.fail(
          new CodeError(
            "too_large",
            `${what} is over the limit of ${limit / 1_048_576} MiB.`,
          ),
        ));
        await reader.cancel();
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(limited, { status, headers });
  }
}

/** The refs a Git server lists, by full name. An empty repository has none. */
function parseRefs(body: Uint8Array): Map<string, string> {
  const refs = new Map<string, string>();
  // Each line is `<4 hex digits of length><id> <ref>[\0<capabilities>]\n`.
  const line = /^(?:0000)?[0-9a-f]{4}([0-9a-f]{40}) ([^\0\n]+)/;
  for (const part of new TextDecoder().decode(body).split("\n")) {
    const [, id, ref] = line.exec(part) ?? [];
    if (id && ref && ref !== "capabilities^{}") refs.set(ref, id);
  }
  return refs;
}

/**
 * Add a HEAD to a list of refs that has none, as when the default branch was
 * never pushed. The Git client looks for one and fails, though it needs none.
 */
function withHead(body: Uint8Array): Uint8Array {
  const refs = parseRefs(body);
  if (refs.has("HEAD")) return body;
  const [id] = refs.values();
  const end = new TextEncoder().encode(`0032${id} HEAD\n0000`);
  const list = new Uint8Array(body.length - 4 + end.length);
  // The list ends with `0000`.
  list.set(body.subarray(0, -4));
  list.set(end, body.length - 4);
  return list;
}

const notFound = (): CodeError =>
  new CodeError(
    "commit_not_found",
    "The remote does not offer this commit. Push it to a branch there first.",
  );

/** The error a Git server sent in place of data; the Git client skips it. */
function refusalIn(chunk: Uint8Array): string | undefined {
  const start = new TextDecoder().decode(chunk.subarray(0, 1_000));
  return /^[0-9a-f]{4}ERR ([^\n]*)/.exec(start)?.[1];
}

function problemOf(status: number): CodeError {
  if (status >= 300 && status < 400) {
    return new CodeError(
      "failed",
      `The remote redirects elsewhere (${status}). Use its final address.`,
    );
  }
  if (status === 401 || status === 403) {
    return new CodeError(
      "token_refused",
      `The remote refused the token (${status}). It may have expired, or not allow this.`,
    );
  }
  if (status === 404) {
    return new CodeError(
      "failed",
      "The remote has no such repository, or the token does not cover it (404).",
    );
  }
  if (status === 413) {
    return new CodeError(
      "failed",
      "The remote refused the push as too large (413).",
    );
  }
  return new CodeError(
    "failed",
    `The remote answered with status ${status}.`,
    status === 408 || status === 429 || status >= 500,
  );
}
