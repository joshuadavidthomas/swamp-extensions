// SPDX-License-Identifier: MIT
/**
 * A test-only Worker for acceptance: it gives the test a way to create and
 * read the local Artifacts namespace that the app's binding uses, and passes
 * the app's own requests through to it. Never deploy it.
 *
 * @module
 */
interface Repo {
  name: string;
  remote: string;
  token: string;
}

interface Handle extends Disposable {
  info(): Promise<{ remote: string }>;
  createToken(
    scope?: "read" | "write",
    ttl?: number,
  ): Promise<{ plaintext: string }>;
}

interface Binding {
  create(
    name: string,
    opts?: { setDefaultBranch?: string },
  ): Promise<Repo>;
  get(name: string): Promise<Handle>;
}

interface AppBinding {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ARTIFACTS: Binding;
  APP: AppBinding;
}

interface TokenReply {
  remote: string;
  token: string;
}

interface ErrorReply {
  error: string;
}

type Reply = Repo | TokenReply | ErrorReply;

const json = (body: Reply, status = 200) => Response.json(body, { status });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v3/")) return await env.APP.fetch(request);
    if (request.method === "POST" && url.pathname === "/_/create") {
      const { name } = await request.json() as { name: string };
      const created = await env.ARTIFACTS.create(name, {
        setDefaultBranch: "main",
      });
      return json(created, 201);
    }
    if (request.method === "POST" && url.pathname === "/_/token") {
      const { repo, scope, ttl } = await request.json() as {
        repo: string;
        scope?: "read" | "write";
        ttl?: number;
      };
      using handle = await env.ARTIFACTS.get(repo);
      const { remote } = await handle.info();
      const token = await handle.createToken(scope, ttl);
      return json({ remote, token: token.plaintext });
    }
    return json({ error: "Not found" }, 404);
  },
};
