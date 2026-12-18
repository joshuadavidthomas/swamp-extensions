// SPDX-License-Identifier: MIT
/**
 * Cloudflare's REST API for Artifacts, on this machine.
 *
 * `wrangler dev` simulates Artifacts with real Git remotes and real token
 * checks, but only for the binding in a Worker. This Worker answers the
 * documented REST requests from that binding. It is a test tool: never deploy
 * it.
 *
 * @module
 */

interface Repo {
  id: string;
  name: string;
  remote: string;
  defaultBranch: string;
  description: string | null;
}

interface RepoInfo extends Repo {
  source: string | null;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string | null;
}

interface TokenInfo {
  id: string;
  scope: string;
  state: string;
  createdAt: string;
  expiresAt: string;
}

/** The parts of the binding that are used here. */
interface Artifacts {
  create(
    name: string,
    options: { description?: string; setDefaultBranch?: string },
  ): Promise<Repo & { token: string }>;
  get(name: string): Promise<{
    info(): Promise<RepoInfo>;
    createToken(
      scope?: string,
      ttl?: number,
    ): Promise<
      { id: string; plaintext: string; scope: string; expiresAt: string }
    >;
    listTokens(): Promise<{ tokens: TokenInfo[] }>;
    revokeToken(id: string): Promise<boolean>;
  }>;
  list(
    options: { limit?: number; cursor?: string },
  ): Promise<{ repos: Omit<RepoInfo, "remote">[]; cursor?: string }>;
  delete(name: string): Promise<boolean>;
}

interface Env {
  ARTIFACTS: Artifacts;
  API_TOKEN: string;
  /** Rewrites the binding's plain-HTTP Git URL for tests that need HTTPS. */
  GIT_PROXY_ORIGIN?: string;
}

type Fields = Record<string, string | number | boolean | null>;

const succeed = (
  result: Fields | Fields[],
  status = 200,
  result_info?: Fields,
) =>
  Response.json(
    { result, success: true, errors: [], messages: [], result_info },
    { status },
  );

const fail = (status: number, code: number, message: string) =>
  Response.json(
    { result: null, success: false, errors: [{ code, message }], messages: [] },
    { status },
  );

const notFound = () => fail(404, 10_200, "Not found");

/** The binding's remote URL, optionally through an HTTPS proxy. */
function remoteFor(remote: string, env: Env): string {
  const origin = env.GIT_PROXY_ORIGIN;
  if (!origin) return remote;
  return `${origin.replace(/\/+$/, "")}${new URL(remote).pathname}`;
}

const described = (repo: RepoInfo, env: Env) => ({
  id: repo.id,
  name: repo.name,
  description: repo.description,
  default_branch: repo.defaultBranch,
  created_at: repo.createdAt,
  updated_at: repo.updatedAt,
  last_push_at: repo.lastPushAt,
  source: repo.source,
  read_only: repo.readOnly,
  remote: remoteFor(repo.remote, env),
});

async function answer(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const [, , , , , , , namespace, kind = "", name = "", sub = ""] = url.pathname
    .split("/").map(decodeURIComponent);
  if (!url.pathname.startsWith("/client/v4/accounts/")) return notFound();
  if (namespace !== "default") return notFound();
  const { ARTIFACTS: artifacts } = env;
  const body = request.method === "POST"
    ? await request.json() as Record<string, string | undefined>
    : {};

  switch (`${request.method} ${kind}${name && "/:name"}${sub && `/${sub}`}`) {
    case "GET ":
      return succeed({ namespace, jurisdiction: "unrestricted" });
    case "POST repos": {
      const repo = await artifacts.create(body.name ?? "", {
        description: body.description,
        setDefaultBranch: body.default_branch,
      });
      return succeed({
        id: repo.id,
        name: repo.name,
        description: repo.description,
        default_branch: repo.defaultBranch,
        remote: remoteFor(repo.remote, env),
        token: repo.token,
      }, 201);
    }
    case "GET repos": {
      const { repos, cursor } = await artifacts.list({
        limit: Number(url.searchParams.get("limit") ?? 50),
        cursor: url.searchParams.get("cursor") ?? undefined,
      });
      const search = url.searchParams.get("search") ?? "";
      const found = repos.filter(({ name }) => name.includes(search));
      // The binding lists repos without their remote; the REST API has it.
      const complete = await Promise.all(
        found.map(async ({ name }) => (await artifacts.get(name)).info()),
      );
      return succeed(complete.map((repo) => described(repo, env)), 200, {
        cursor: cursor ?? "",
        per_page: found.length,
        count: found.length,
      });
    }
    case "GET repos/:name":
      return succeed(described(await (await artifacts.get(name)).info(), env));
    case "DELETE repos/:name": {
      const { id } = await (await artifacts.get(name)).info();
      return await artifacts.delete(name) ? succeed({ id }, 202) : notFound();
    }
    case "GET repos/:name/tokens": {
      const { tokens } = await (await artifacts.get(name)).listTokens();
      const active = tokens.filter(({ state }) => state === "active");
      return succeed(
        active.map(({ id, scope, state, createdAt, expiresAt }) => ({
          id,
          scope,
          state,
          created_at: createdAt,
          expires_at: expiresAt,
        })),
        200,
        { page: 1, per_page: active.length, total_pages: 1 },
      );
    }
    case "POST tokens": {
      const { repo = "", scope, ttl } = body;
      const token = await (await artifacts.get(repo)).createToken(
        scope,
        ttl === undefined ? undefined : Number(ttl),
      );
      return succeed({
        id: token.id,
        plaintext: token.plaintext,
        scope: token.scope,
        expires_at: token.expiresAt,
      }, 201);
    }
    case "DELETE tokens/:name": {
      // The binding revokes per repo, and the REST API per namespace.
      const { repos } = await artifacts.list({ limit: 200 });
      for (const repo of repos) {
        const handle = await artifacts.get(repo.name);
        if (await handle.revokeToken(name)) return succeed({ id: name });
      }
      return notFound();
    }
    default:
      return fail(400, 10_100, "No such route");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const given = request.headers.get("Authorization");
    if (given !== `Bearer ${env.API_TOKEN}`) {
      return fail(401, 10_000, "Authentication error");
    }
    try {
      return await answer(request, env);
    } catch (error) {
      const { code, numericCode, message } = error as Error & {
        code?: string;
        numericCode?: number;
      };
      const status = code === "NOT_FOUND"
        ? 404
        : code === "ALREADY_EXISTS"
        ? 409
        : numericCode
        ? 400
        : 500;
      return fail(status, numericCode ?? 10_000, message);
    }
  },
};
