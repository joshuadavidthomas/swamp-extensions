// SPDX-License-Identifier: MIT
/**
 * A real Git server for the tests: `git http-backend` behind a token check,
 * with faults on demand. The app's tests run in the Workers runtime and cannot
 * start processes, so they reach it over HTTP (`/_/...`).
 *
 * @module
 */
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Buffer } from "node:buffer";
import process from "node:process";
import { z } from "npm:zod@4";
import type { Branch, Fault, Files, Seen } from "./git_types.ts";

export type { Branch, Entry, Fault, Files, Seen } from "./git_types.ts";

const StringEntrySchema = z.string();
const TextEntrySchema = z.object({ text: z.string(), mode: z.number() });
const LinkEntrySchema = z.object({ link: z.string() });
const FilesSchema = z.record(
  z.string(),
  z.union([StringEntrySchema, TextEntrySchema, LinkEntrySchema]),
);
const FaultSchema = z.enum([
  "drop-request",
  "drop-reply",
  "hang-request",
  "hang-reply",
  "unavailable",
  "redirect",
  "echo",
]);
const ControlBodySchema = z.record(z.string(), z.json());
type ControlBody = z.output<typeof ControlBodySchema>;
const CreateControl = z.object({ history: z.array(FilesSchema) });
const EmptyControl = z.object({});
const GitControl = z.object({ remote: z.string(), args: z.array(z.string()) });
const RemoteControl = z.object({ remote: z.string() });
const HookControl = z.object({ remote: z.string(), script: z.string() });
const FaultControl = z.object({
  match: z.string(),
  path: z.string().optional(),
  fault: FaultSchema,
  times: z.number(),
});
const SeenControl = z.object({ match: z.string() });
const AddressSchema = z.looseObject({ port: z.number() });

const IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  // The machine's own configuration must not change a test.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // Nor may Git start a cleanup that goes on in the background.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "gc.auto",
  GIT_CONFIG_VALUE_0: "0",
  GIT_CONFIG_KEY_1: "maintenance.auto",
  GIT_CONFIG_VALUE_1: "false",
};

/** Run Git and return exactly what it prints. */
function output(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...IDENTITY },
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Run Git and return what it prints, without the last line break. */
export function git(cwd: string, ...args: string[]): string {
  return output(cwd, ...args).trim();
}

function writeFiles(dir: string, files: Files): void {
  for (const [path, entry] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    const link = LinkEntrySchema.safeParse(entry);
    if (link.success) {
      symlinkSync(link.data.link, full);
      continue;
    }
    const text = TextEntrySchema.safeParse(entry);
    if (text.success) {
      writeFileSync(full, text.data.text, { mode: text.data.mode });
      continue;
    }
    writeFileSync(full, StringEntrySchema.parse(entry));
  }
}

async function read(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export class GitServer {
  readonly root: string = mkdtempSync(join(tmpdir(), "git-server-"));
  readonly seen: Seen[] = [];
  /** What goes wrong next, at addresses that contain every given part. */
  readonly faults: {
    match: string;
    path?: string;
    fault: Fault;
    times: number;
  }[] = [];
  /** Repositories that take the token only as a bearer token. */
  readonly bearerOnly: Set<string> = new Set();
  readonly #server: Server;
  #repos = 0;

  constructor(readonly token: string) {
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch((error) => {
        response.writeHead(500).end(String(error));
      });
    });
  }

  async listen(port = 0): Promise<this> {
    await new Promise<void>((resolve) =>
      this.#server.listen(port, "127.0.0.1", resolve)
    );
    return this;
  }

  get url(): string {
    const address = AddressSchema.safeParse(this.#server.address());
    if (!address.success) throw new Error("?");
    return `http://127.0.0.1:${address.data.port}`;
  }

  /** An empty repository that takes pushes; returns its address. */
  empty(): string {
    const name = `repo${++this.#repos}.git`;
    git(this.root, "init", "--quiet", "--bare", "-b", "main", name);
    git(join(this.root, name), "config", "http.receivepack", "true");
    return `${this.url}/${name}`;
  }

  /** A repository with one commit per entry of `history` on `main`. */
  create(history: Files[]) {
    const remote = this.empty();
    const work = mkdtempSync(join(this.root, "work-"));
    git(work, "init", "--quiet", "-b", "main");
    const commits = history.map((files) => {
      writeFiles(work, files);
      git(work, "add", "--all", "--force");
      git(work, "commit", "--quiet", "--allow-empty", "-m", "start");
      return git(work, "rev-parse", "HEAD");
    });
    git(work, "push", "--quiet", this.#dir(remote), "main");
    rmSync(work, { recursive: true });
    return { remote, commits };
  }

  #dir(remote: string): string {
    return join(this.root, new URL(remote).pathname.slice(1));
  }

  /** Run Git inside a repository on the server. */
  git(remote: string, ...args: string[]): string {
    return git(this.#dir(remote), ...args);
  }

  /** Run a script before each push to a repository; it can refuse the push. */
  hook(remote: string, script: string): void {
    const hooks = join(this.#dir(remote), "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-receive"), script, { mode: 0o755 });
  }

  /** Every branch of a repository. */
  branches(remote: string): Record<string, Branch> {
    const names = this.git(
      remote,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
    ).split("\n").filter(Boolean);
    return Object.fromEntries(names.map((name) => {
      const [commit = "", ...parents] = this
        .git(remote, "rev-list", "--parents", "-1", name).split(" ");
      const files: Branch["files"] = {};
      const tree = this.git(remote, "ls-tree", "-r", "-z", name);
      for (const line of tree.split("\0").filter(Boolean)) {
        const [, mode = "", type, id = "", path = ""] =
          /^(\d+) (\w+) (\w+)\t(.*)$/s.exec(line) ?? [];
        const text = type === "blob"
          ? output(this.#dir(remote), "cat-file", "blob", id)
          : id;
        files[path] = { mode, text };
      }
      return [name, { commit, parents, files }];
    }));
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
    rmSync(this.root, { recursive: true, force: true });
  }

  async #handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { pathname, search, searchParams } = new URL(
      request.url ?? "/",
      this.url,
    );
    const body = await read(request);
    if (pathname.startsWith("/_/")) {
      const parsed = body.length ? JSON.parse(body.toString()) : {};
      const result = this.#control(
        pathname.slice(3),
        ControlBodySchema.parse(parsed),
      );
      response.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(result ?? null));
      return;
    }
    const { authorization } = request.headers;
    const path = pathname + search;
    this.seen.push({ method: request.method ?? "", path, authorization });

    const planned = this.faults.find((fault) =>
      fault.times > 0 && path.includes(fault.match) &&
      path.startsWith(fault.path ?? "/")
    );
    if (planned) planned.times--;
    switch (planned?.fault) {
      case "drop-request":
        request.socket.destroy();
        return;
      case "hang-request":
        return;
      case "unavailable":
        response.writeHead(503).end("Busy");
        return;
      case "redirect":
        response.writeHead(302, {
          Location: `${this.url}/elsewhere${path}`,
        }).end();
        return;
      case "echo": {
        const [, encoded = ""] = (authorization ?? "").split(" ");
        const decoded = Buffer.from(encoded, "base64").toString();
        const said = `You sent ${authorization}, which is ${decoded}`;
        response.writeHead(403, said.replace(/[^\x20-\x7e]/g, "?")).end(said);
        return;
      }
    }

    const basic = Buffer.from(`x-access-token:${this.token}`)
      .toString("base64");
    const bearer = [...this.bearerOnly].some((remote) =>
      pathname.startsWith(new URL(remote).pathname)
    );
    const expected = bearer ? `Bearer ${this.token}` : `Basic ${basic}`;
    if (authorization !== expected) {
      response.writeHead(401, { "WWW-Authenticate": "Basic" }).end("No");
      return;
    }
    await this.#backend(request, response, {
      body,
      pathname,
      query: String(searchParams),
      lost: planned?.fault,
    });
  }

  /** Hand a request to `git http-backend`, which speaks CGI. */
  async #backend(
    request: IncomingMessage,
    response: ServerResponse,
    { body, pathname, query, lost }: {
      body: Buffer;
      pathname: string;
      query: string;
      lost: Fault | undefined;
    },
  ): Promise<void> {
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        ...IDENTITY,
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathname,
        QUERY_STRING: query,
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(body.length),
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        REMOTE_USER: "test",
        REMOTE_ADDR: "127.0.0.1",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.on("error", () => {});
    child.stdin.end(body);
    const chunks: Buffer[] = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    const output = Buffer.concat(chunks);
    if (lost === "hang-reply") return;
    if (lost === "drop-reply") {
      request.socket.destroy();
      return;
    }
    const end = output.indexOf("\r\n\r\n");
    const headers = output.subarray(0, end).toString().split("\r\n")
      .map((line: string) => line.split(/: */, 2) as [string, string]);
    const status =
      headers.find(([name]: [string, string]) => name === "Status")?.[1] ??
        "200";
    for (const [name, value] of headers) {
      if (name !== "Status") response.setHeader(name, value);
    }
    response.writeHead(parseInt(status)).end(output.subarray(end + 4));
  }

  #control(action: string, input: ControlBody) {
    switch (action) {
      case "create":
        return this.create(CreateControl.parse(input).history);
      case "empty":
        EmptyControl.parse(input);
        return this.empty();
      case "git": {
        const { remote, args } = GitControl.parse(input);
        return this.git(remote, ...args);
      }
      case "branches":
        return this.branches(RemoteControl.parse(input).remote);
      case "hook": {
        const { remote, script } = HookControl.parse(input);
        return this.hook(remote, script);
      }
      case "bearer":
        this.bearerOnly.add(RemoteControl.parse(input).remote);
        return;
      case "fault":
        this.faults.push(FaultControl.parse(input));
        return;
      case "seen":
        return this.seen.filter(({ path }) =>
          path.includes(SeenControl.parse(input).match)
        );
      default:
        throw new Error(`Unknown action ${action}`);
    }
  }
}

/** Start the server for Vitest; tests read its address with `inject`. */
export default async function setup(
  { provide }: { provide: (key: string, value: string) => void },
): Promise<() => Promise<void>> {
  const server = await new GitServer("canary-git-token-0123456789").listen();
  provide("gitServer", server.url);
  provide("gitToken", server.token);
  return () => server.close();
}
