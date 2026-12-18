/**
 * A private git repository over HTTPS: `git http-backend` behind Deno.serve.
 *
 * Every request must carry the token, so a checkout that works proves the
 * token reached the worker, and the token can then be searched for there.
 */

export interface GitServer {
  readonly port: number;
  stop(): Promise<void>;
}

export function startGitServer(options: {
  root: string;
  token: string;
  cert: string;
  key: string;
}): GitServer {
  const server = Deno.serve(
    {
      port: 0,
      hostname: "127.0.0.1",
      cert: options.cert,
      key: options.key,
      onListen: () => {},
    },
    (request) => {
      const sent = request.headers.get("authorization") ?? "";
      const password = sent.startsWith("Basic ")
        ? atob(sent.slice("Basic ".length)).split(":").slice(1).join(":")
        : "";
      if (password !== options.token) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="proof"' },
        });
      }
      return backend(request, options.root);
    },
  );
  return {
    port: (server.addr as Deno.NetAddr).port,
    stop: () => server.shutdown(),
  };
}

/** Runs one request through git's CGI program. */
async function backend(request: Request, root: string): Promise<Response> {
  const url = new URL(request.url);
  const child = new Deno.Command("git", {
    args: ["http-backend"],
    env: {
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
      GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();

  const writer = child.stdin.getWriter();
  await writer.write(new Uint8Array(await request.arrayBuffer()));
  await writer.close();
  const { stdout } = await child.output();

  let split = 0;
  while (
    split < stdout.length &&
    !(stdout[split] === 13 && stdout[split + 1] === 10 &&
      stdout[split + 2] === 13 && stdout[split + 3] === 10)
  ) split++;

  const headers = new Headers();
  let status = 200;
  for (
    const line of new TextDecoder().decode(stdout.slice(0, split)).split("\r\n")
  ) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = parseInt(value);
    else headers.set(name, value);
  }
  return new Response(stdout.slice(split + 4), { status, headers });
}
