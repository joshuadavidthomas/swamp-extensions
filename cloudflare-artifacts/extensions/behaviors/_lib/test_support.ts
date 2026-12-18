// SPDX-License-Identifier: MIT
/**
 * A fake Cloudflare with real Git behind it, real checkouts, and a method
 * context that keeps what is stored.
 *
 * The fake follows Cloudflare's published OpenAPI schema. Its Git side is
 * `git http-backend`, Git's own server, behind the same token check that
 * Cloudflare documents.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { extension } from "../artifacts.ts";
import type { Globals } from "./api.ts";
import type { MethodContext } from "./operations.ts";
import type { JsonRecord, Scope } from "./schemas.ts";

/** The fake account's API token. */
export const API_TOKEN = "cf-api-token-0123456789";

const ENV = {
  PATH: Deno.env.get("PATH") ?? "",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Run Git as a person would, and return what it printed. */
export async function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
  stdin?: string,
): Promise<string> {
  const child = new Deno.Command("git", {
    args,
    cwd,
    env: { ...ENV, HOME: Deno.env.get("HOME") ?? "/", ...env },
    clearEnv: true,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (stdin !== undefined) {
    await new Blob([stdin]).stream().pipeTo(child.stdin);
  }
  const { success, stdout, stderr } = await child.output();
  const [out, err] = [stdout, stderr].map((b) => new TextDecoder().decode(b));
  if (!success) throw new Error(`git ${args.join(" ")}: ${out}${err}`);
  return out.trimEnd();
}

interface FakeToken {
  id: string;
  plaintext: string;
  scope: Scope;
  ttl: number;
  state: "active" | "revoked";
}

interface FakeRepo {
  info: JsonRecord & { id: string; name: string; default_branch: string };
  dir: string;
  tokens: FakeToken[];
}

/** One request the fake received. */
export interface Call {
  method: string;
  path: string;
  authorization: string | null;
  body?: JsonRecord;
}

/** Answers a request instead of the fake, or lets it through with nothing. */
export type Fault = (
  call: Call,
) => Response | undefined | Promise<Response | undefined>;

/** A failure in Cloudflare's envelope. */
export const failure = (
  status: number,
  code: number,
  message = "no",
  headers: HeadersInit = {},
) =>
  Response.json(
    { result: null, success: false, errors: [{ code, message }], messages: [] },
    { status, headers },
  );

const success = (
  result: JsonRecord | JsonRecord[],
  status = 200,
  result_info?: JsonRecord,
) =>
  Response.json(
    { result, success: true, errors: [], messages: [], result_info },
    { status },
  );

const randomHex = (length: number) =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(length / 2)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/** A Cloudflare account with one namespace, `default`. */
export class FakeCloudflare implements AsyncDisposable {
  readonly calls: Call[] = [];
  /** Answer the next requests whose "METHOD path" matches. */
  readonly faults: { match: RegExp; fault: Fault }[] = [];
  readonly repos = new Map<string, FakeRepo>();
  jurisdiction: string | undefined = "unrestricted";
  pageSize = 200;
  /** What every token was, also after its repo is gone. */
  readonly secrets: string[] = [];
  readonly #server: Deno.HttpServer<Deno.NetAddr>;

  private constructor(private readonly dir: string) {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#answer(request),
    );
    Deno.env.set("CLOUDFLARE_API_BASE_URL", `${this.url}/client/v4`);
  }

  static async start(): Promise<FakeCloudflare> {
    return new FakeCloudflare(await Deno.makeTempDir({ prefix: "fake-cf-" }));
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}`;
  }

  /** Let the next matching requests fail. */
  fail(match: RegExp, fault: Fault, times = 1): void {
    for (let n = 0; n < times; n++) this.faults.push({ match, fault });
  }

  /** Requests whose "METHOD path" matches. */
  seen(match: RegExp): Call[] {
    return this.calls.filter(({ method, path }) =>
      match.test(`${method} ${path}`)
    );
  }

  tokens(repo: string): FakeToken[] {
    return this.repos.get(repo)?.tokens ?? [];
  }

  async addRepo(name: string, info: JsonRecord = {}): Promise<FakeRepo> {
    const dir = `${this.dir}/${crypto.randomUUID()}.git`;
    await git(this.dir, ["init", "-q", "--bare", "-b", "main", dir]);
    const time = new Date().toISOString();
    const repo: FakeRepo = {
      dir,
      tokens: [],
      info: {
        id: `repo_${randomHex(12)}`,
        name,
        description: null,
        default_branch: "main",
        created_at: time,
        updated_at: time,
        last_push_at: null,
        source: null,
        read_only: false,
        remote: `${this.url}/git/default/${name}.git`,
        ...info,
      },
    };
    this.repos.set(name, repo);
    return repo;
  }

  #addToken(repo: FakeRepo, scope: Scope, ttl: number): FakeToken {
    const expires = Math.floor(Date.now() / 1_000) + ttl;
    const token: FakeToken = {
      id: randomHex(16),
      plaintext: `art_v2_x_${randomHex(40)}?expires=${expires}`,
      scope,
      ttl,
      state: "active",
    };
    repo.tokens.push(token);
    this.secrets.push(token.plaintext);
    return token;
  }

  async #answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const call: Call = {
      method: request.method,
      path: url.pathname + url.search,
      authorization: request.headers.get("Authorization"),
    };
    const rest = url.pathname.startsWith("/client/v4/");
    if (rest) {
      const text = await request.text();
      if (text) call.body = JSON.parse(text);
    }
    this.calls.push(call);
    const index = this.faults.findIndex(({ match }) =>
      match.test(`${call.method} ${call.path}`)
    );
    if (index !== -1) {
      const [{ fault }] = this.faults.splice(index, 1);
      const response = await fault(call);
      if (response) return response;
    }
    return rest ? await this.#rest(call, url) : await this.#git(request, url);
  }

  async #rest(call: Call, url: URL): Promise<Response> {
    if (call.authorization !== `Bearer ${API_TOKEN}`) {
      return failure(401, 10000, "Authentication error");
    }
    const [, , , , account, , , namespace, kind, name, sub] = url.pathname
      .split("/").map(decodeURIComponent);
    if (account !== "acct" || namespace !== "default") {
      return failure(404, 10200, "Namespace not found");
    }
    const route = `${call.method} ${kind ?? ""}${name ? "/:name" : ""}${
      sub ? `/${sub}` : ""
    }`;
    const repo = this.repos.get(name ?? String(call.body?.repo));
    switch (route) {
      case "GET ":
        return this.jurisdiction
          ? success({
            namespace,
            jurisdiction: this.jurisdiction,
            repo_count: this.repos.size,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          })
          : failure(404, 10200, "Namespace not found");
      case "POST repos": {
        const { name, description = null, default_branch = "main" } = call
          .body!;
        if (this.repos.has(String(name))) {
          return failure(409, 10201, "Repository already exists");
        }
        const { info, ...created } = await this.addRepo(String(name), {
          description,
          default_branch,
        });
        const token = this.#addToken({ info, ...created }, "write", 86_400);
        const { id, remote, default_branch: branch } = info;
        return success({
          id,
          name,
          description,
          default_branch: branch,
          remote,
          token: token.plaintext,
        }, 201);
      }
      case "GET repos":
        return this.#list(url.searchParams);
      case "GET repos/:name":
        return repo ? success(repo.info) : notFound();
      case "DELETE repos/:name":
        this.repos.delete(name);
        return repo ? success({ id: repo.info.id }, 202) : notFound();
      case "POST tokens": {
        if (!repo) return notFound();
        const { scope = "write", ttl = 86_400 } = call.body!;
        const token = this.#addToken(repo, scope as Scope, Number(ttl));
        return success({
          id: token.id,
          plaintext: token.plaintext,
          scope,
          expires_at: new Date(Date.now() + Number(ttl) * 1_000).toISOString(),
        }, 201);
      }
      case "GET repos/:name/tokens": {
        if (!repo) return notFound();
        const active = repo.tokens.filter(({ state }) => state === "active");
        const page = Number(url.searchParams.get("page"));
        const size = Math.min(
          this.pageSize,
          Number(url.searchParams.get("per_page")),
        );
        return success(
          active.slice((page - 1) * size, page * size).map((token) => ({
            id: token.id,
            scope: token.scope,
            state: token.state,
            created_at: "2026-01-01T00:00:00Z",
            expires_at: "2026-01-02T00:00:00Z",
          })),
          200,
          {
            page,
            per_page: size,
            total_pages: Math.ceil(active.length / size),
          },
        );
      }
      case "DELETE tokens/:name": {
        const token = [...this.repos.values()].flatMap(({ tokens }) => tokens)
          .find(({ id }) => id === name);
        if (token?.state !== "active") return notFound();
        token.state = "revoked";
        return success({ id: token.id });
      }
      default:
        return failure(400, 10100, `No such route: ${route}`);
    }
  }

  #list(query: URLSearchParams): Response {
    const size = Math.min(this.pageSize, Number(query.get("limit")));
    const from = Number(query.get("cursor") ?? 0);
    const all = [...this.repos.values()].map(({ info }) => info)
      .filter(({ name }) => name.includes(query.get("search") ?? ""));
    const more = from + size < all.length;
    return success(all.slice(from, from + size), 200, {
      per_page: size,
      count: Math.min(size, all.length - from),
      cursor: more ? String(from + size) : "",
    });
  }

  /** Check the token, then let Git's own server answer. */
  async #git(request: Request, url: URL): Promise<Response> {
    const [, , , file, ...rest] = url.pathname.split("/");
    const repo = this.repos.get(file.replace(/\.git$/, ""));
    if (!repo) return new Response("Not found", { status: 404 });
    const given = request.headers.get("Authorization")?.match(/^Bearer (.+)$/);
    const token = repo.tokens.find(({ plaintext, state }) =>
      state === "active" && plaintext === given?.[1]
    );
    if (!token) return new Response("Unauthorized", { status: 401 });
    const pushes = `${url.pathname}${url.search}`.includes("git-receive-pack");
    if (pushes && token.scope !== "write") {
      return new Response("Token requires write scope", { status: 403 });
    }
    const child = new Deno.Command("git", {
      args: ["http-backend"],
      clearEnv: true,
      env: {
        PATH: ENV.PATH,
        HOME: this.dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: repo.dir,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "token",
        PATH_INFO: `/${rest.join("/")}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get("Content-Type") ?? "",
        HTTP_CONTENT_ENCODING: request.headers.get("Content-Encoding") ?? "",
        // Cloudflare answers pushes only in protocol version 1.
        GIT_PROTOCOL: pushes ? "" : request.headers.get("Git-Protocol") ?? "",
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const sent = (request.body ?? new Blob().stream()).pipeTo(child.stdin)
      .catch(() => {});
    const [{ stdout }] = await Promise.all([child.output(), sent]);
    const end = new TextDecoder("latin1").decode(stdout).indexOf("\r\n\r\n");
    const headers = new Headers();
    let status = 200;
    for (
      const line of new TextDecoder().decode(stdout.subarray(0, end)).split(
        "\r\n",
      )
    ) {
      const [name, value] = line.split(": ");
      if (name === "Status") status = parseInt(value);
      else headers.set(name, value);
    }
    return new Response(stdout.subarray(end + 4), { status, headers });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    Deno.env.delete("CLOUDFLARE_API_BASE_URL");
    await this.#server.shutdown();
    await Deno.remove(this.dir, { recursive: true });
  }
}

const notFound = () => failure(404, 10200, "Repository not found");

/**
 * A folder for checkouts that is also the home folder, so that the settings of
 * whoever runs the tests play no part. It fails when a method leaves temporary
 * files behind.
 */
export class Workshop implements AsyncDisposable {
  /** The variables set here, as they were before: undefined when unset. */
  readonly #before = new Map<string, string | undefined>();
  readonly temporary: string;

  private constructor(readonly dir: string) {
    this.temporary = `${dir}/tmp`;
    // Git reads the user's files from XDG_CONFIG_HOME when it is set, as it is
    // on GitHub's runners, and from HOME otherwise.
    const set = {
      HOME: dir,
      TMPDIR: this.temporary,
      XDG_CONFIG_HOME: `${dir}/.config`,
    };
    for (const [name, value] of Object.entries(set)) {
      this.#before.set(name, Deno.env.get(name));
      Deno.env.set(name, value);
    }
  }

  static async open(): Promise<Workshop> {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ prefix: "workshop-" }),
    );
    await Deno.mkdir(`${dir}/tmp`);
    return new Workshop(dir);
  }

  /** Make a checkout with one commit of the given files. */
  async checkout(files: Files = {}, name = "checkout"): Promise<string> {
    const dir = `${this.dir}/${name}`;
    await git(this.dir, ["init", "-q", "-b", "main", dir]);
    await write(dir, files);
    if (Object.keys(files).length) await commitAll(dir);
    return dir;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const [name, value] of this.#before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
    const left = Array.from(Deno.readDirSync(this.temporary));
    await Deno.remove(this.dir, { recursive: true });
    if (left.length) throw new Error(`Left behind: ${left[0].name}`);
  }
}

/** Contents by path; null removes a file. */
export type Files = Record<string, string | Uint8Array | null>;

const encoder = new TextEncoder();

/** Write or remove files. */
export async function write(dir: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const file = `${dir}/${path}`;
    if (content === null) {
      await Deno.remove(file, { recursive: true });
      continue;
    }
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeFile(
      file,
      content instanceof Uint8Array ? content : encoder.encode(content),
    );
  }
}

/** Commit everything in a checkout. */
export async function commitAll(dir: string, message = "work"): Promise<void> {
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
}

/**
 * Everything on disk below a folder: kind, mode, content, and the time of the
 * last change. Without `.git`, it has only what Git itself keeps of a file.
 */
export async function inventory(
  dir: string,
  withGit = true,
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const visit = async (path: string) => {
    for await (const { name } of Deno.readDir(`${dir}/${path}`)) {
      if (!withGit && path === "" && name === ".git") continue;
      const child = path ? `${path}/${name}` : name;
      const file = `${dir}/${child}`;
      const info = await Deno.lstat(file);
      const kind = info.isSymlink
        ? `link ${await Deno.readLink(file)}`
        : info.isDirectory
        ? "folder"
        : `file ${await digest(await Deno.readFile(file))}`;
      const time = withGit ? ` ${info.mtime?.getTime()}` : "";
      // Git keeps only whether the owner may execute a file.
      const mode = withGit
        ? info.mode
        : info.isFile && (info.mode ?? 0) & 0o100;
      found[child] = `${kind} ${mode}${time}`;
      if (info.isDirectory) await visit(child);
      // Git does not keep empty folders.
      if (!withGit && info.isDirectory) delete found[child];
    }
  };
  await visit("");
  return found;
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).toHex();
}

/** Data that outlives one method call, as a Swamp repository does. */
export class Store {
  readonly records = new Map<string, JsonRecord>();
  readonly logs: string[] = [];
  /** Throw instead of storing. */
  broken = false;

  constructor(private readonly globals: Partial<Globals> = {}) {}

  /** The context a new Swamp process would give a method. */
  context(signal = new AbortController().signal): MethodContext {
    const log = (message: string, properties?: JsonRecord) => {
      this.logs.push(message + JSON.stringify(properties ?? {}));
    };
    return {
      globalArgs: {
        account_id: "acct",
        namespace: "default",
        apiToken: API_TOKEN,
        ...this.globals,
      },
      signal,
      logger: { info: log, warning: log },
      writeResource: (spec, name, data) => {
        if (this.broken) return Promise.reject(new Error("The disk is full"));
        const { schema } = extension
          .resources[spec as keyof typeof extension.resources];
        const parsed = z.strictObject(schema.shape).parse(data);
        // Through JSON, as Swamp stores it.
        this.records.set(name, JSON.parse(JSON.stringify(parsed)));
        return Promise.resolve({ name });
      },
      readResource: (name) => Promise.resolve(this.records.get(name) ?? null),
    };
  }
}

const [methods] = extension.methods;
/** Name of an added method. */
export type MethodName = keyof typeof methods;

/** Run a method as Swamp does, and return the record it wrote. */
export async function call(
  store: Store,
  name: MethodName,
  args: JsonRecord,
  signal?: AbortSignal,
  // deno-lint-ignore no-explicit-any
): Promise<any> {
  const ctx = store.context(signal);
  const method = methods[name];
  const parsed = method.arguments.parse({ ...ctx.globalArgs, ...args });
  // The methods take different arguments, which the schema has just checked.
  const { dataHandles } = await method.execute(parsed as never, ctx);
  return store.records.get(dataHandles[0].name);
}
