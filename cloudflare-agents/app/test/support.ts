// SPDX-License-Identifier: MIT
/** Requests to the app, and sessions for one test each. @module */
import { env } from "cloudflare:test";
import { inject } from "vitest";
import type { Branch, Fault, Files, Seen } from "../../scripts/git_types.ts";
import app from "../src/index.ts";
import type { CodeSource, SubmitRequest } from "../src/protocol.ts";
import { ARTIFACTS, GIT_TOKEN } from "./artifacts.ts";
import { ai, says } from "./worker.ts";

export const TOKEN = "test-token-0123456789";
const AGENT = "/v3/agents/pi-agent";

declare module "vitest" {
  interface ProvidedContext {
    gitServer: string;
    gitToken: string;
  }
}

export interface Call {
  token?: string | null;
  headers?: Record<string, string>;
  body?: string;
  method?: string;
  env?: Partial<Env>;
}

export async function call(path: string, options: Call = {}) {
  const { token = TOKEN, body, method = body ? "POST" : "GET" } = options;
  const headers = new Headers(options.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  const request = new Request<unknown, IncomingRequestCfProperties>(
    `https://app.example${path}`,
    { method, headers, body },
  );
  const response = await app.fetch(request, {
    ...env,
    ...options.env,
    ARTIFACTS,
  });
  // deno-lint-ignore no-explicit-any
  return { status: response.status, body: await response.json<any>() };
}

let count = 0;
/** A session no other test uses. */
export function session() {
  const id = `s${++count}`;
  const base = `${AGENT}/${id}`;
  return {
    id,
    submit: (body: Partial<SubmitRequest>) =>
      call(`${base}/operations`, {
        body: JSON.stringify({ operationId: "op", ...body }),
      }),
    read: (waitMs = 10_000, operationId = "op") =>
      call(`${base}/operations/${operationId}?waitMs=${waitMs}`),
    retry: (operationId = "op") =>
      call(`${base}/operations/${operationId}/retry`, { method: "POST" }),
    abort: (operationId = "op") =>
      call(`${base}/operations/${operationId}/abort`, { method: "POST" }),
    remove: (query = "") => call(`${base}${query}`, { method: "DELETE" }),
    transcript: async () => (await call(`${base}/transcript`)).body.messages,
  };
}

/** A model that answers only after `open()`. */
export function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  ai.answer = async (request) => {
    await promise;
    return await says("late")(request);
  };
  return { open: resolve };
}

export const codeOf = ({ status, body }: Awaited<ReturnType<typeof call>>) => [
  status,
  body.error?.code,
];

/** The Git server's address and the token it wants. */
export const GIT = inject("gitServer");
export { ARTIFACTS, GIT_TOKEN };

/** A value the Git server's control route can take. */
type ControlValue =
  | string
  | number
  | boolean
  | null
  | readonly ControlValue[]
  | { readonly [key: string]: ControlValue };

/** The body of a control request. */
type ControlBody = { readonly [key: string]: ControlValue };

// deno-lint-ignore no-explicit-any
async function control(action: string, input: ControlBody = {}): Promise<any> {
  const response = await fetch(`${GIT}/_/${action}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await response.text());
  return await response.json();
}

let repos = 0;

/** A new repository on the Git server, with one commit per entry. */
export async function repository(...history: Files[]) {
  const { remote, commits }: { remote: string; commits: string[] } =
    await control("create", { history });
  const repo = `repo${++repos}`;
  ARTIFACTS.register(repo, remote);
  const path = new URL(remote).pathname;
  const commit = commits.at(-1)!;
  const seen = (): Promise<Seen[]> => control("seen", { match: path });
  return {
    repo,
    remote,
    commit,
    commits,
    /** What to send as `code`. */
    code: (change: Partial<CodeSource> = {}): CodeSource => ({
      repo,
      commit,
      branch: "result",
      ...change,
    }),
    git: (...args: string[]): Promise<string> =>
      control("git", { remote, args }),
    branches: (): Promise<Record<string, Branch>> =>
      control("branches", { remote }),
    /** Make the next requests whose address has `match` go wrong. */
    fault: (match: string, fault: Fault, times = 1) =>
      control("fault", { match, fault, times, path }),
    /** Run a script before each push. */
    hook: (script: string) => control("hook", { remote, script }),
    seen,
    /** Whether a request whose address has `match` has come in. */
    reached: (match: string) => async () =>
      (await seen()).some((request) => request.path.includes(match)),
  };
}
