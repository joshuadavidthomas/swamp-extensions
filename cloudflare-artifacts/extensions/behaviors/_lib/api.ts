// SPDX-License-Identifier: MIT
/**
 * Client for the Artifacts part of Cloudflare's REST API.
 *
 * The base type has a client of its own, but it is not exported, has no
 * cancellation, and puts whole responses into its errors. This one takes the
 * same credentials in the same order. Replies are untrusted: they are limited
 * in size and validated, and credentials are removed from messages.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  ArtifactsError,
  AuthError,
  MismatchError,
  NotFoundError,
  RefusedError,
  UnavailableError,
} from "./errors.ts";
import { pause } from "./pause.ts";
import {
  ApiNamespaceSchema,
  type ApiRepo,
  ApiRepoSchema,
  type ApiToken,
  type ApiTokenInfo,
  ApiTokenInfoSchema,
  ApiTokenSchema,
  EnvelopeSchema,
  type JsonRecord,
  type Scope,
} from "./schemas.ts";
import { clean, isLoopback } from "./text.ts";

const DEFAULT_BASE = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8_388_608;
const ATTEMPTS = 5;
const MAX_RETRY_MS = 15_000;
const MAX_REPOS = 10_000;
const MAX_TOKEN_PAGES = 100;

const ALREADY_EXISTS = 10_201;
/** Importing, forking, creating, activating, busy, or rate limited. */
const TEMPORARY = new Set([
  10_302,
  10_303,
  10_304,
  10_305,
  10_306,
  10_401,
  10_403,
]);

/** The base type's configuration, as far as it is used here. */
export interface Globals {
  account_id: string;
  namespace?: string;
  jurisdiction?: string;
  apiToken?: string;
  apiKey?: string;
  email?: string;
}

/** What a new repo should look like. */
export interface NewRepo {
  name: string;
  description?: string;
  defaultBranch?: string;
}

interface Reply {
  status: number;
  result: unknown;
  info?: z.output<typeof EnvelopeSchema>["result_info"];
  code?: number;
  message: string;
}

/** Headers of a request. */
type RequestHeaders = Record<string, string>;

/** Find the credentials the way the base type does. */
function credentials(globals: Globals): RequestHeaders {
  const token = globals.apiToken ?? Deno.env.get("CLOUDFLARE_API_TOKEN");
  if (token) return { Authorization: `Bearer ${token}` };
  const key = globals.apiKey ?? Deno.env.get("CLOUDFLARE_API_KEY");
  const email = globals.email ?? Deno.env.get("CLOUDFLARE_EMAIL");
  if (key && email) return { "X-Auth-Key": key, "X-Auth-Email": email };
  throw new AuthError(
    "There are no Cloudflare credentials. Set the global argument apiToken with a vault reference, or the CLOUDFLARE_API_TOKEN environment variable.",
  );
}

/** Where the API is. `cf` reads the same variable too. */
function baseUrl(): URL {
  const value = Deno.env.get("CLOUDFLARE_API_BASE_URL") || DEFAULT_BASE;
  const url = URL.parse(value.replace(/\/+$/, ""));
  const safe = url && !url.username && !url.password && !url.search &&
    (url.protocol === "https:" ||
      url.protocol === "http:" && isLoopback(url.hostname));
  if (!safe) {
    throw new ArtifactsError(
      "CLOUDFLARE_API_BASE_URL must be an https URL without credentials. Plain http works only for this machine.",
    );
  }
  return url;
}

/** Speaks to one Artifacts namespace. */
export class ArtifactsApi {
  readonly #base = baseUrl();
  readonly #headers: RequestHeaders;
  readonly #namespacePath: string;
  readonly namespace: string;

  constructor(
    private readonly globals: Globals,
    private readonly signal: AbortSignal,
  ) {
    if (!globals.namespace) {
      throw new ArtifactsError(
        "Set the global argument namespace. The repo methods work inside one namespace.",
      );
    }
    this.namespace = globals.namespace;
    this.#headers = credentials(globals);
    this.#namespacePath = `/accounts/${
      encodeURIComponent(globals.account_id)
    }/artifacts/namespaces/${encodeURIComponent(globals.namespace)}`;
  }

  /**
   * Make sure the namespace has the configured jurisdiction. Creating a repo
   * also creates a missing namespace, but without any jurisdiction, and that
   * cannot be changed later.
   */
  async checkJurisdiction(): Promise<void> {
    const wanted = this.globals.jurisdiction;
    if (!wanted) return;
    const reply = await this.#request("GET", "");
    if (reply.status === 404) {
      throw new NotFoundError(
        `The namespace "${this.namespace}" does not exist. Run the create method first, so that it gets the jurisdiction "${wanted}".`,
      );
    }
    const { jurisdiction } = this.#result(reply, ApiNamespaceSchema);
    if (jurisdiction !== wanted) {
      throw new MismatchError(
        `The namespace "${this.namespace}" has the jurisdiction "${
          clean(jurisdiction)
        }", not "${wanted}".`,
      );
    }
  }

  /** Create a repo, or return the one that has the name already. */
  async createRepo(
    { name, description, defaultBranch }: NewRepo,
  ): Promise<{ repo: ApiRepo; created: boolean }> {
    const body = { name, description, default_branch: defaultBranch };
    const reply = await this.#request("POST", "/repos", body);
    if (reply.code !== ALREADY_EXISTS) {
      // The reply also has a token, which the schema drops.
      return { repo: this.#repo(reply), created: true };
    }
    const repo = await this.findRepo(name);
    if (!repo) {
      throw new UnavailableError(
        `Cloudflare says that the repo "${name}" exists, but cannot find it. It may still be being deleted; try again later.`,
      );
    }
    return { repo, created: false };
  }

  /** Read a repo; undefined when there is none. */
  async findRepo(name: string): Promise<ApiRepo | undefined> {
    const reply = await this.#request("GET", `/repos/${encode(name)}`);
    return reply.status === 404 ? undefined : this.#repo(reply);
  }

  /** Read a repo that must exist. */
  async getRepo(name: string): Promise<ApiRepo> {
    const repo = await this.findRepo(name);
    if (!repo) {
      throw new NotFoundError(
        `There is no repo "${name}" in the namespace "${this.namespace}".`,
      );
    }
    return repo;
  }

  /** List repos, newest first. */
  async listRepos(
    search?: string,
  ): Promise<{ repos: ApiRepo[]; truncated: boolean }> {
    const repos: ApiRepo[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    while (repos.length < MAX_REPOS) {
      const query = new URLSearchParams({ limit: "200" });
      if (search) query.set("search", search);
      if (cursor) query.set("cursor", cursor);
      const reply = await this.#request("GET", `/repos?${query}`);
      repos.push(...this.#result(reply, z.array(ApiRepoSchema)));
      cursor = reply.info?.cursor;
      // A repeated cursor would never end.
      if (!cursor || cursors.has(cursor)) return { repos, truncated: false };
      cursors.add(cursor);
    }
    return { repos: repos.slice(0, MAX_REPOS), truncated: true };
  }

  /** Delete a repo; false when it was gone already. */
  async deleteRepo(name: string): Promise<boolean> {
    const reply = await this.#request("DELETE", `/repos/${encode(name)}`);
    if (reply.status === 404) return false;
    this.#result(reply, z.object({ id: z.string() }));
    return true;
  }

  /** Make a token for one repo. */
  async createToken(
    repo: string,
    scope: Scope,
    ttlSeconds: number,
  ): Promise<ApiToken> {
    const body = { repo, scope, ttl: ttlSeconds };
    const reply = await this.#request("POST", "/tokens", body);
    if (reply.status === 404) {
      throw new NotFoundError(
        `There is no repo "${repo}" in the namespace "${this.namespace}".`,
      );
    }
    const token = this.#result(reply, ApiTokenSchema);
    if (token.scope !== scope) {
      await this.revokeToken(token.id);
      throw this.#unexpected();
    }
    return token;
  }

  /** The active tokens of a repo. */
  async listTokens(repo: string): Promise<ApiTokenInfo[]> {
    const tokens: ApiTokenInfo[] = [];
    for (let page = 1; page <= MAX_TOKEN_PAGES; page++) {
      const reply = await this.#request(
        "GET",
        `/repos/${encode(repo)}/tokens?state=active&per_page=100&page=${page}`,
      );
      if (reply.status === 404) return tokens;
      tokens.push(...this.#result(reply, z.array(ApiTokenInfoSchema)));
      if (page >= (reply.info?.total_pages ?? 1)) break;
    }
    return tokens;
  }

  /**
   * Revoke a token; false when Cloudflare does not know it. It can take about a
   * second before Cloudflare knows a new token, so that answer is checked.
   */
  async revokeToken(id: string, signal = this.signal): Promise<boolean> {
    for (let attempt = 1;; attempt++) {
      const reply = await this.#request(
        "DELETE",
        `/tokens/${encode(id)}`,
        undefined,
        signal,
      );
      if (reply.status !== 404) {
        this.#result(reply, z.object({ id: z.string() }));
        return true;
      }
      if (attempt === 3) return false;
      await pause(1_000, signal);
    }
  }

  #repo(reply: Reply): ApiRepo {
    const repo = this.#result(reply, ApiRepoSchema);
    const url = URL.parse(repo.remote);
    const local = isLoopback(this.#base.hostname);
    const safe = url && !url.username && !url.password && !url.search &&
      !url.hash && (url.protocol === "https:" ||
        local && url.protocol === "http:" && isLoopback(url.hostname));
    // The files and a token are sent there.
    if (!safe) throw this.#unexpected();
    return repo;
  }

  #result<S extends z.ZodType>(reply: Reply, schema: S): z.output<S> {
    const { status, code, message } = reply;
    if (status === 401 || status === 403) {
      throw new AuthError(
        `Cloudflare refused the credentials (${status}): ${message} They need the permission Artifacts: Edit.`,
      );
    }
    if (status === 404) throw new NotFoundError(message);
    if (status < 200 || status > 299 || code !== undefined) {
      throw new RefusedError(
        code,
        `Cloudflare refused (${status}): ${message}`,
      );
    }
    const parsed = schema.safeParse(reply.result);
    if (!parsed.success) throw this.#unexpected();
    return parsed.data;
  }

  #unexpected(): ArtifactsError {
    return new ArtifactsError(
      `${this.#base.hostname} sent a reply that is not what the Artifacts API documents.`,
    );
  }

  /** Send a request, again when it failed for a passing reason. */
  async #request(
    method: string,
    path: string,
    body?: JsonRecord,
    signal = this.signal,
  ): Promise<Reply> {
    for (let attempt = 1;; attempt++) {
      let wait: number | undefined;
      let failure: UnavailableError;
      try {
        const { reply, retryAfter } = await this.#send(
          method,
          path,
          body,
          signal,
        );
        const temporary = reply.status === 429 || reply.status >= 500 ||
          TEMPORARY.has(reply.code ?? 0);
        if (!temporary) return reply;
        wait = retryAfter;
        failure = new UnavailableError(
          `Cloudflare is not ready (${reply.status}): ${reply.message}`,
        );
      } catch (error) {
        if (!(error instanceof UnavailableError)) throw error;
        failure = error;
      }
      if (attempt === ATTEMPTS) throw failure;
      await pause(Math.min(wait ?? 250 * 2 ** attempt, MAX_RETRY_MS), signal);
    }
  }

  async #send(
    method: string,
    path: string,
    body: JsonRecord | undefined,
    signal: AbortSignal,
  ): Promise<{ reply: Reply; retryAfter?: number }> {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const headers = new Headers(this.#headers);
    if (body) headers.set("Content-Type", "application/json");
    let status: number;
    let text: string;
    let retryAfter: number | undefined;
    try {
      const response = await fetch(
        `${this.#base.href.replace(/\/$/, "")}${this.#namespacePath}${path}`,
        {
          method,
          headers,
          body: body && JSON.stringify(body),
          // A redirect could send the credentials somewhere else.
          redirect: "manual",
          signal: AbortSignal.any([signal, timeout]),
        },
      );
      status = response.status;
      const seconds = Number(response.headers.get("Retry-After") ?? NaN);
      if (seconds >= 0) retryAfter = seconds * 1_000;
      text = await this.#readText(response);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ArtifactsError) throw error;
      const cause = error instanceof Error && error.cause instanceof Error
        ? error.cause
        : error;
      throw new UnavailableError(
        timeout.aborted
          ? `${this.#base.hostname} did not answer in ${REQUEST_TIMEOUT_MS} ms.`
          : `Could not reach ${this.#base.hostname}: ${
            this.#clean(cause instanceof Error ? cause.message : String(cause))
          }`,
      );
    }
    return { reply: this.#parse(status, text), retryAfter };
  }

  async #readText({ body }: Response): Promise<string> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for await (const chunk of body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw this.#unexpected();
      chunks.push(chunk);
    }
    return await new Blob(chunks).text();
  }

  #parse(status: number, text: string): Reply {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const envelope = EnvelopeSchema.safeParse(json);
    if (!envelope.success) {
      // Proxies and gateways answer errors with their own pages.
      if (status < 400) throw this.#unexpected();
      return { status, result: undefined, message: `HTTP status ${status}.` };
    }
    const { success, errors, result, result_info: info } = envelope.data;
    const message = errors.map((error) => `${error.message} (${error.code})`)
      .join("; ");
    return {
      status,
      result,
      info,
      code: success ? undefined : errors[0]?.code ?? 0,
      message: this.#clean(message || `HTTP status ${status}.`),
    };
  }

  #clean(text: string): string {
    const secrets = Object.values(this.#headers)
      .map((value) => value.replace(/^Bearer /, ""));
    return clean(text, secrets);
  }
}

const encode = encodeURIComponent;
