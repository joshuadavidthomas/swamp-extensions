// SPDX-License-Identifier: MIT
/**
 * The parts of Cloudflare's API and image registry that Wrangler calls to
 * deploy, inspect, and delete the app, kept in memory. The real Wrangler runs
 * against them, so a deployment is tested without an account. They run nothing
 * that is uploaded.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** The fake account, and the only token it takes. */
export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const API_TOKEN = `fake-api-${crypto.randomUUID()}`;

const Binding = z.looseObject({
  type: z.string(),
  name: z.string(),
  text: z.string().optional(),
});
const Metadata = z.looseObject({
  bindings: z.array(Binding),
  /** Kinds of binding that the version before keeps, as `secret_text`. */
  keep_bindings: z.array(z.string()).optional(),
  exports: z.record(
    z.string(),
    z.looseObject({ type: z.string(), storage: z.string().optional() }),
  ).optional(),
});

/** One uploaded version of a Worker. */
export interface FakeVersion {
  id: string;
  createdAt: string;
  metadata: z.output<typeof Metadata>;
}

/** A container application, as Cloudflare's API describes it. */
export interface FakeApplication {
  id: string;
  name: string;
  scheduling_policy: string;
  durable_objects: { namespace_id: string };
  created_at: string;
  instances: number;
  health: { instances: Record<string, number> };
}

/** A Worker's versions, the live one last. */
export interface FakeWorker {
  versions: FakeVersion[];
  /** Namespace ids of its Durable Object classes. */
  namespaces: Map<string, string>;
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: number, message: string) {
    super(message);
  }
}
const noWorker = () =>
  new Refusal(404, 10007, "This Worker does not exist on your account.");

/** Where the next page of a list starts. */
interface PageInfo {
  per_page: number;
  page_token?: string;
  next_page_token?: string;
}

/** A list's result with its own `result_info`, as a paged list has. */
class Page {
  constructor(
    readonly result: FakeApplication[],
    readonly info: PageInfo,
  ) {}
}

/** What Wrangler gets back after uploading a version. */
interface Uploaded {
  id: string;
  tag: string;
  etag: string;
  deployment_id: string;
  startup_time_ms: number;
}

/** Applications in one page when `page_token` is given without `per_page`. */
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

/** A stand-in for `https://api.cloudflare.com/client/v4`. */
export class FakeCloudflare {
  readonly workers = new Map<string, FakeWorker>();
  /** Container applications by id. A Worker's delete leaves them. */
  readonly applications = new Map<string, FakeApplication>();
  /** Every request, as `METHOD /path`. */
  readonly seen: string[] = [];
  /** Requests it has no answer for, which a test should look at. */
  readonly unknown: string[] = [];
  /** Id for the next version, such as the one a local app reports. */
  nextVersionId?: string;
  /** Runs when a request is done, before its answer; it may never return. */
  hook: (method: string, path: string) => Promise<void> | void = () => {};
  readonly #server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (request) => this.#serve(request),
  );

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}/client/v4`;
  }

  [Symbol.asyncDispose](): Promise<void> {
    // A held request never finishes, so do not wait for it.
    void this.#server.shutdown();
    return Promise.resolve();
  }

  /** Store a Worker, as if someone else had deployed it. */
  add(name: string, bindings: z.output<typeof Binding>[] = []): void {
    this.#store(name, { bindings });
  }

  /** Store a Durable Object's container application, as another deploy would. */
  addApplication(name: string): FakeApplication {
    const id = crypto.randomUUID().replaceAll("-", "");
    const application = {
      id,
      name,
      scheduling_policy: "durable_object",
      durable_objects: { namespace_id: id },
      created_at: new Date().toISOString(),
      instances: 0,
      health: { instances: { active: 1, healthy: 1, failed: 0 } },
    };
    this.applications.set(id, application);
    return application;
  }

  async #serve(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const path = pathname.replace("/client/v4", "");
    this.seen.push(`${request.method} ${path}`);
    try {
      if (request.headers.get("Authorization") !== `Bearer ${API_TOKEN}`) {
        throw new Refusal(403, 10000, "Authentication error");
      }
      const answer = await this.#answer(request, path);
      await this.hook(request.method, path);
      const paged = answer instanceof Page;
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: paged ? answer.result : answer,
        result_info: paged
          ? answer.info
          : { page: 1, per_page: 1000, total_pages: 1 },
      });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { status, code, message } = error;
      return Response.json(
        { success: false, errors: [{ code, message }], messages: [] },
        { status },
      );
    }
  }

  async #answer(request: Request, path: string): Promise<unknown> {
    const account = `/accounts/${ACCOUNT_ID}`;
    if (path === `${account}/workers/subdomain`) return { subdomain: "fake" };
    if (path === `${account}/workers/durable_objects/namespaces`) {
      return [...this.workers].flatMap(([script, { namespaces }]) =>
        [...namespaces].map(([name, id]) => ({
          ...{ id, script, class: name, name: `${script}_${name}` },
          use_sqlite: true,
        }))
      );
    }
    if (path === `${account}/storage/kv/namespaces`) return [];
    if (path.startsWith(`${account}/workers/tails/by-consumer/`)) return [];
    if (path.startsWith(`${account}/containers/`)) {
      return this.#containers(
        request,
        path.slice(`${account}/containers`.length),
      );
    }
    const [, kind, name, rest = ""] =
      /^\/accounts\/\w+\/workers\/(scripts|services|workers)\/([^/]+)(?:\/(.+))?$/
        .exec(path) ?? [];
    if (kind === "scripts" && rest === "" && request.method === "PUT") {
      return this.#upload(name, await request.formData());
    }
    const worker = name ? this.workers.get(name) : undefined;
    if (kind && !worker) throw noWorker();
    if (!worker) return this.#unknown(request.method, path);
    const live = worker.versions.at(-1)!;
    if (kind === "services") {
      if (request.method === "DELETE") {
        this.workers.delete(name);
        return null;
      }
      return {
        default_environment: {
          environment: "production",
          script: { tag: "tag", tags: [], last_deployed_from: "wrangler" },
        },
      };
    }
    if (kind === "workers" && rest === "") {
      return { id: name, name, subdomain: { enabled: true } };
    }
    if (rest === "deployments") {
      const deployment = {
        ...{ id: live.id, source: "wrangler", strategy: "percentage" },
        ...{ created_on: live.createdAt, author_email: "a@example.invalid" },
        versions: [{ version_id: live.id, percentage: 100 }],
      };
      return { deployments: [deployment] };
    }
    if (rest.startsWith("versions/")) {
      const version = worker.versions
        .find(({ id }) => id === rest.slice("versions/".length));
      if (!version) throw new Refusal(404, 10021, "No such version.");
      return {
        ...{ id: version.id, number: 1, annotations: {} },
        metadata: { created_on: version.createdAt },
        resources: {
          bindings: version.metadata.bindings
            // Cloudflare never returns a secret's value.
            .map((each) =>
              each.type === "secret_text" ? { ...each, text: undefined } : each
            )
            .map((each) =>
              each.type === "durable_object_namespace"
                ? {
                  ...each,
                  namespace_id: worker.namespaces.get(String(each.class_name)),
                }
                : each
            ),
          script: { handlers: ["fetch"] },
          script_runtime: {},
        },
      };
    }
    if (rest === "subdomain") return { enabled: true, previews_enabled: false };
    if (rest === "references") return { services: { incoming: [] } };
    if (rest === "secrets") {
      return live.metadata.bindings
        .filter(({ type }) => type === "secret_text")
        .map(({ name, type }) => ({ name, type }));
    }
    // A new version without the secret, deployed at once.
    const [, secret] = /^secrets\/([^/]+)$/.exec(rest) ?? [];
    if (secret && request.method === "DELETE") {
      const { bindings } = live.metadata;
      const gone = decodeURIComponent(secret);
      if (!bindings.some((each) => each.name === gone)) {
        throw new Refusal(404, 10056, "This secret does not exist.");
      }
      this.#store(name, {
        ...live.metadata,
        bindings: bindings.filter((each) => each.name !== gone),
      });
      return null;
    }
    if (rest === "script-settings" || rest === "settings") return {};
    if (rest === "routes" || rest === "schedules") return [];
    return this.#unknown(request.method, path);
  }

  /** The containers' part of the account, under `/containers`. */
  async #containers(request: Request, path: string): Promise<unknown> {
    const { method } = request;
    if (path === "/me") {
      return {
        external_account_id: ACCOUNT_ID,
        limits: {
          vcpu_per_deployment: 4,
          memory_mib_per_deployment: 12_288,
          disk_mb_per_deployment: 20_000,
        },
      };
    }
    if (/^\/registries\/[^/]+\/credentials$/.test(path) && method === "POST") {
      return { username: "v1", password: REGISTRY_PASSWORD };
    }
    if (path === "/image-preparations" && method === "POST") {
      return { status: "ready" };
    }
    if (path === "/applications" && method === "GET") {
      return this.#applicationPage(new URL(request.url).searchParams);
    }
    if (path === "/applications" && method === "POST") {
      const { name, scheduling_policy, durable_objects } = await request.json();
      const application = {
        id: durable_objects.namespace_id,
        name,
        scheduling_policy,
        durable_objects,
        created_at: new Date().toISOString(),
        instances: 0,
        health: { instances: { active: 0, healthy: 0, failed: 0 } },
      };
      this.applications.set(application.id, application);
      return application;
    }
    const [, id] = /^\/applications\/([^/]+)$/.exec(path) ?? [];
    const application = id && this.applications.get(id);
    if (id && !application) {
      throw new Refusal(404, 1000, "Application not found.");
    }
    if (application && method === "GET") return application;
    if (application && method === "PATCH") return application;
    if (application && method === "DELETE") {
      this.applications.delete(id);
      return {};
    }
    return this.#unknown(method, `/containers${path}`);
  }

  /**
   * All applications, unless `per_page` or `page_token` asks for a page, as
   * Cloudflare does. A page's token is where the next page starts.
   */
  #applicationPage(query: URLSearchParams): FakeApplication[] | Page {
    const all = [...this.applications.values()];
    const [perPage, token] = [query.get("per_page"), query.get("page_token")];
    if (perPage === null && token === null) return all;
    const size = Math.min(Number(perPage ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
    const start = token === null ? 0 : Number(atob(token));
    if (!Number.isInteger(size) || size < 1 || !Number.isInteger(start)) {
      throw new Refusal(400, 1000, "Bad paging.");
    }
    const end = start + size;
    return new Page(all.slice(start, end), {
      per_page: size,
      ...(token !== null && { page_token: token }),
      ...(end < all.length && { next_page_token: btoa(String(end)) }),
    });
  }

  #unknown(method: string, path: string): never {
    this.unknown.push(`${method} ${path}`);
    throw new Refusal(404, 7003, `The fake API has no ${method} ${path}`);
  }

  #upload(name: string, form: FormData): Uploaded {
    const metadata = form.get("metadata");
    const version = this.#store(
      name,
      Metadata.parse(JSON.parse(String(metadata))),
    );
    return {
      ...{ id: name, tag: "tag", etag: version.id },
      ...{ deployment_id: version.id, startup_time_ms: 1 },
    };
  }

  #store(name: string, metadata: FakeVersion["metadata"]): FakeVersion {
    const worker: FakeWorker = this.workers.get(name) ??
      { versions: [], namespaces: new Map() };
    // What Wrangler asks to keep comes from the live version.
    const { keep_bindings: keep = [], ...rest } = metadata;
    const given = new Set(rest.bindings.map(({ name }) => name));
    const kept = (worker.versions.at(-1)?.metadata.bindings ?? [])
      .filter(({ name, type }) => keep.includes(type) && !given.has(name));
    metadata = { ...rest, bindings: [...rest.bindings, ...kept] };
    const version = {
      id: this.nextVersionId ?? crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      metadata,
    };
    worker.versions.push(version);
    for (const [each, { type }] of Object.entries(metadata.exports ?? {})) {
      if (type !== "durable-object" || worker.namespaces.has(each)) continue;
      worker.namespaces.set(each, crypto.randomUUID().replaceAll("-", ""));
    }
    this.workers.set(name, worker);
    return version;
  }
}

/** The password the registry gives out, which no file may have afterwards. */
export const REGISTRY_PASSWORD = `fake-registry-${crypto.randomUUID()}`;

/**
 * Cloudflare's image registry, as Wrangler talks to it: over HTTPS, with
 * its own certificate. Deleting a tag deletes its image, with every other tag
 * of the same digest. Docker cannot push to it, so `dockerShim` writes a
 * `docker` that tells it what would have been pushed.
 */
export class FakeImageRegistry {
  /** Tags of each repository, named with the account, and their digests. */
  readonly repositories = new Map<string, Map<string, string>>();
  readonly seen: string[] = [];

  readonly #tls: Deno.HttpServer<Deno.NetAddr>;
  readonly #control: Deno.HttpServer<Deno.NetAddr>;

  private constructor(readonly certFile: string, cert: string, key: string) {
    this.#tls = Deno.serve(
      { hostname: "127.0.0.1", port: 0, cert, key, onListen: () => {} },
      (request) => this.#answer(request),
    );
    this.#control = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#controlled(request),
    );
  }

  /** Start it, with a certificate in `dir` that Wrangler is told to trust. */
  static async start(dir: string): Promise<FakeImageRegistry> {
    const [certFile, keyFile] = [`${dir}/registry.pem`, `${dir}/registry.key`];
    const { success, stderr } = await new Deno.Command("openssl", {
      args: [
        // RSA: Deno refuses the EC keys of macOS's LibreSSL.
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=fake"],
        ...["-addext", "subjectAltName=IP:127.0.0.1"],
        ...["-keyout", keyFile, "-out", certFile],
      ],
      stdout: "null",
    }).output();
    if (!success) throw new Error(new TextDecoder().decode(stderr));
    return new FakeImageRegistry(
      certFile,
      await Deno.readTextFile(certFile),
      await Deno.readTextFile(keyFile),
    );
  }

  /** What Wrangler calls the registry, for `CLOUDFLARE_CONTAINER_REGISTRY`. */
  get host(): string {
    return `127.0.0.1:${this.#tls.addr.port}`;
  }

  /** Tags of a repository, without the account. */
  tags(repository: string): string[] {
    return [
      ...this.repositories.get(`${ACCOUNT_ID}/${repository}`)?.keys() ??
        [],
    ];
  }

  /**
   * Write a `docker` that goes to `docker` for everything but signing in to
   * this registry, pushing to it, and asking it for a manifest.
   */
  async dockerShim(path: string): Promise<void> {
    const { stdout } = await new Deno.Command("sh", {
      args: ["-c", "command -v docker"],
    }).output();
    const docker = new TextDecoder().decode(stdout).trim();
    const control = `http://127.0.0.1:${this.#control.addr.port}`;
    await Deno.writeTextFile(path, SHIM(docker, this.host, control), {
      mode: 0o755,
    });
  }

  [Symbol.asyncDispose](): Promise<void> {
    void this.#tls.shutdown();
    void this.#control.shutdown();
    return Promise.resolve();
  }

  #answer(request: Request): Response {
    const { pathname } = new URL(request.url);
    this.seen.push(`${request.method} ${pathname}`);
    if (pathname === "/v2/_catalog") {
      const repositories = Object.fromEntries(
        [...this.repositories].map(([name, tags]) => [name, [...tags.keys()]]),
      );
      return Response.json({ repositories });
    }
    if (pathname === "/v2/gc/layers") return new Response(null);
    const [, repository, tag] =
      /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(pathname) ?? [];
    const tags = this.repositories.get(repository);
    const digest = tags?.get(tag);
    if (!tags || !digest) return new Response(null, { status: 404 });
    if (request.method === "DELETE") {
      for (const [each, other] of tags) {
        if (other === digest) tags.delete(each);
      }
      if (!tags.size) this.repositories.delete(repository);
      return new Response(null, { status: 202 });
    }
    return new Response(null, {
      headers: { "Docker-Content-Digest": digest },
    });
  }

  async #controlled(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/push") {
      const { repository, tag, digest } = await request.json();
      const tags = this.repositories.get(repository) ?? new Map();
      tags.set(tag, digest);
      this.repositories.set(repository, tags);
      return new Response(null);
    }
    const [, repository, , tag, digest] =
      /^[^/]+\/(.+?)(:([^:@/]+)|@(sha256:.+))$/.exec(
        url.searchParams.get("ref") ?? "",
      ) ?? [];
    const tags = this.repositories.get(repository);
    const found = digest
      ? [...tags?.values() ?? []].find((each) => each === digest)
      : tags?.get(tag);
    return found ? new Response(found) : new Response(null, { status: 404 });
  }
}

/** The `docker` that `dockerShim` writes, in Node.js. */
const SHIM = (docker: string, host: string, control: string) =>
  `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const [command, ...rest] = process.argv.slice(2);
const ours = (ref) => ref?.startsWith(${JSON.stringify(host + "/")});
if (command === "login") {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
} else if (command === "push" && ours(rest[0])) {
  const ref = rest[0];
  const { stdout } = spawnSync(${JSON.stringify(docker)},
    ["image", "inspect", "--format", "{{.Id}}", ref], { encoding: "utf8" });
  const at = ref.lastIndexOf(":");
  const repository = ref.slice(ref.indexOf("/") + 1, at);
  await fetch(${JSON.stringify(control + "/push")}, {
    method: "POST",
    body: JSON.stringify({ repository, tag: ref.slice(at + 1), digest: stdout.trim() }),
  });
} else if (command === "manifest" && ours(rest.at(-1))) {
  const url = new URL(${JSON.stringify(control + "/manifest")});
  url.searchParams.set("ref", rest.at(-1));
  const response = await fetch(url);
  if (!response.ok) {
    console.error("manifest unknown");
    process.exit(1);
  }
  console.log(JSON.stringify({ Descriptor: { digest: await response.text() } }));
} else {
  const { status } = spawnSync(${
    JSON.stringify(docker)
  }, process.argv.slice(2), {
    stdio: "inherit",
  });
  process.exit(status ?? 1);
}
`;
