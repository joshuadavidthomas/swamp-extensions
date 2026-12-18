// SPDX-License-Identifier: MIT
/**
 * The parts of Cloudflare's API and image registry that `cf` calls to deploy,
 * inspect, and delete the app, kept in memory. The real `cf` runs against
 * them, so a deployment is tested without an account. They run nothing that is
 * uploaded.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { z } from "npm:zod@4";

/** The fake account, and the only token it takes. */
export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const API_TOKEN = `fake-api-${crypto.randomUUID()}`;
const REGISTRY_USER = "v1";
const REGISTRY_PASSWORD = `fake-registry-${crypto.randomUUID()}`;

const Binding = z.looseObject({
  type: z.string(),
  name: z.string(),
  text: z.string().optional(),
  class_name: z.string().optional(),
  namespace_id: z.string().optional(),
  namespace: z.string().optional(),
  script_name: z.string().optional(),
});
const ApplicationInput = z.looseObject({
  name: z.string(),
  scheduling_policy: z.string(),
  durable_objects: z.object({ namespace_id: z.string() }),
});
type ApplicationInput = z.output<typeof ApplicationInput>;
const ApplicationPatch = z.looseObject({
  name: z.string().optional(),
  scheduling_policy: z.string().optional(),
  durable_objects: z.object({ namespace_id: z.string() }).optional(),
});
interface Application extends ApplicationInput {
  id: string;
}
const Metadata = z.looseObject({
  bindings: z.array(Binding),
  /** Kinds of binding that the version before keeps, as `secret_text`. */
  keep_bindings: z.array(z.string()).optional(),
  exports: z.record(
    z.string(),
    z.looseObject({ type: z.string(), storage: z.string().optional() }),
  ).optional(),
  containers: z.unknown().optional(),
});

/** One uploaded version of a Worker. */
export interface FakeVersion {
  id: string;
  createdAt: string;
  metadata: z.output<typeof Metadata>;
}

/** A Worker's versions, the live one last. */
export interface FakeWorker {
  versions: FakeVersion[];
}

class Refusal extends Error {
  constructor(readonly status: number, readonly code: number, message: string) {
    super(message);
  }
}
const noWorker = () =>
  new Refusal(404, 10007, "This Worker does not exist on your account.");

/** What `cf` gets back after uploading a version. */
interface Uploaded {
  id: string;
  version_id: string;
  tag: string;
  etag: string;
  deployment_id: string;
  startup_time_ms: number;
  default_environment: string;
  has_preview: boolean;
}

/** A stand-in for Cloudflare's API and its managed image registry. */
export class FakeCloudflare {
  readonly workers = new Map<string, FakeWorker>();
  /** Every request, as `METHOD /path`. */
  readonly seen: string[] = [];
  /** Requests it has no answer for, which a test should look at. */
  readonly unknown: string[] = [];
  /** Id for the next version, such as the one a local app reports. */
  nextVersionId?: string;
  /** Runs when a request is done, before its answer; it may never return. */
  hook: (method: string, path: string) => Promise<void> | void = () => {};
  readonly #namespaces = new Map<string, string>();
  readonly #namespaceList = new Map<
    string,
    { script: string; class: string }
  >();
  readonly #applications = new Map<string, Application>();
  readonly #manifests = new Map<
    string,
    { type: string; body: Uint8Array }
  >();
  readonly #tags = new Map<string, string>();
  readonly #server: Deno.HttpServer<Deno.NetAddr>;
  readonly #registry: Deno.HttpServer<Deno.NetAddr>;

  constructor(certificate: { cert: string; key: string }) {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#serve(request),
    );
    this.#registry = Deno.serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        cert: certificate.cert,
        key: certificate.key,
        onListen: () => {},
      },
      (request) => this.#registryRequest(request),
    );
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}/client/v4`;
  }

  /** The managed registry's host and port. */
  get registry(): string {
    return `127.0.0.1:${this.#registry.addr.port}`;
  }

  /** Names of the container applications deployed. */
  get applicationNames(): string[] {
    return [...this.#applications.values()].map(({ name }) => name);
  }

  /** Image repositories and tags in the fake registry. */
  get imageTags(): Record<string, string[]> {
    const repositories: Record<string, string[]> = {};
    for (const reference of this.#tags.keys()) {
      const separator = reference.lastIndexOf(":");
      const repository = reference.slice(0, separator);
      (repositories[repository] ??= []).push(
        reference.slice(separator + 1),
      );
    }
    return repositories;
  }

  /** Add an image tag, as a successful `docker push` would. */
  addImage(reference: string): void {
    const prefix = `${this.registry}/`;
    const path = reference.startsWith(prefix)
      ? reference.slice(prefix.length)
      : reference;
    const separator = path.lastIndexOf(":");
    const repository = path.slice(0, separator);
    const tag = path.slice(separator + 1);
    const body = new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json" },
      layers: [],
    }));
    const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    this.#manifests.set(digest, {
      type: "application/vnd.oci.image.manifest.v1+json",
      body,
    });
    this.#tags.set(`${repository}:${tag}`, digest);
  }

  [Symbol.asyncDispose](): Promise<void> {
    // A held request never finishes, so do not wait for it.
    void this.#server.shutdown();
    void this.#registry.shutdown();
    return Promise.resolve();
  }

  /** Store a Worker, as if someone else had deployed it. */
  add(name: string, bindings: z.output<typeof Binding>[] = []): void {
    this.#store(name, { bindings });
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
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: answer,
        result_info: { page: 1, per_page: 1000, total_pages: 1 },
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

  #namespaceId(script: string, className: string): string {
    const key = `${script}:${className}`;
    let id = this.#namespaces.get(key);
    if (id === undefined) {
      id = crypto.randomUUID().replaceAll("-", "");
      this.#namespaces.set(key, id);
      this.#namespaceList.set(id, { script, class: className });
    }
    return id;
  }

  #versionResponse(name: string, version: FakeVersion) {
    const bindings = version.metadata.bindings
      // Cloudflare never returns a secret's value.
      .map((each) => {
        const binding = each.type === "secret_text"
          ? { ...each, text: undefined }
          : { ...each };
        if (
          binding.type === "durable_object_namespace" &&
          binding.class_name !== undefined
        ) {
          return {
            ...binding,
            namespace_id: binding.namespace_id ??
              this.#namespaceId(name, binding.class_name),
            script_name: binding.script_name ?? name,
          };
        }
        return binding;
      });
    const env = Object.fromEntries(
      bindings.map(({ name: bindingName, ...binding }) => [
        bindingName ?? "",
        binding,
      ]),
    );
    return {
      id: version.id,
      number: 1,
      metadata: { created_on: version.createdAt },
      annotations: {},
      bindings,
      env,
      resources: {
        bindings,
        script: { etag: version.id, handlers: ["fetch"] },
        script_runtime: { containers: version.metadata.containers },
      },
    };
  }

  async #answer(request: Request, path: string): Promise<unknown> {
    const account = `/accounts/${ACCOUNT_ID}`;
    const containers = `${account}/containers`;
    if (path === `${containers}/me`) {
      return {
        external_account_id: ACCOUNT_ID,
        limits: {
          vcpu_per_deployment: 4,
          memory_mib_per_deployment: 6144,
          disk_mb_per_deployment: 20480,
        },
      };
    }
    if (
      path.startsWith(`${containers}/registries/`) &&
      path.endsWith("/credentials")
    ) {
      return { username: REGISTRY_USER, password: REGISTRY_PASSWORD };
    }
    if (path === `${containers}/registries` && request.method === "POST") {
      return {
        registry_host: this.registry,
        username: REGISTRY_USER,
        password: REGISTRY_PASSWORD,
      };
    }
    if (path === `${containers}/image-preparations`) {
      return { status: "ready", image: "" };
    }
    const applications = `${containers}/applications`;
    if (path === applications) {
      if (request.method === "POST") {
        const body = ApplicationInput.parse(await request.json());
        const id = body.durable_objects.namespace_id;
        const application = { ...body, id };
        this.#applications.set(id, application);
        return application;
      }
      return [...this.#applications.values()];
    }
    if (path.startsWith(`${applications}/`)) {
      const id = path.slice(`${applications}/`.length);
      if (request.method === "GET") {
        const found = this.#applications.get(id);
        if (found === undefined) {
          throw new Refusal(404, 1000, "Application not found.");
        }
        return found;
      }
      if (request.method === "PATCH") {
        const found = this.#applications.get(id);
        if (found === undefined) {
          throw new Refusal(404, 1000, "Application not found.");
        }
        const patch = ApplicationPatch.parse(await request.json());
        this.#applications.set(id, { ...found, ...patch } as Application);
        return this.#applications.get(id);
      }
      if (request.method === "DELETE") {
        if (!this.#applications.delete(id)) {
          throw new Refusal(404, 1000, "Application not found.");
        }
        return null;
      }
      throw new Refusal(400, 1001, "Unsupported application method.");
    }
    if (path === `${account}/workers/subdomain`) return { subdomain: "fake" };
    if (path === `${account}/workers/durable_objects/namespaces`) {
      return [...this.#namespaceList].map(([id, item]) => ({
        id,
        script: item.script,
        class: item.class,
        name: `${item.script}_${item.class}`,
        use_sqlite: true,
      }));
    }
    if (path === `${account}/workers/workers` && request.method === "GET") {
      return [...this.workers.keys()].map((workerName) => ({
        id: workerName,
        name: workerName,
        script: workerName,
        preview: undefined,
        dispatch_namespace: undefined,
      }));
    }
    if (path === `${account}/workers/workers` && request.method === "POST") {
      const body = await request.json() as { name: string };
      this.workers.set(
        body.name,
        this.workers.get(body.name) ?? {
          versions: [],
        },
      );
      return {
        id: body.name,
        name: body.name,
        subdomain: { enabled: true, previews_enabled: false },
      };
    }
    if (path === `${account}/storage/kv/namespaces`) return [];
    if (path.startsWith(`${account}/workers/tails/by-consumer/`)) return [];
    const [, kind, name, rest = ""] =
      /^\/accounts\/\w+\/workers\/(scripts|services|workers)\/([^/]+)(?:\/(.+))?$/
        .exec(path) ?? [];
    if (kind === "scripts" && (rest === "" || rest === "versions")) {
      if (
        (request.method === "PUT" && rest === "") ||
        (request.method === "POST" && rest === "versions")
      ) {
        return this.#upload(name, await request.formData());
      }
    }
    const worker = name ? this.workers.get(name) : undefined;
    if (kind && !worker) throw noWorker();
    if (!worker) return this.#unknown(request.method, path);
    const live = worker.versions.at(-1)!;
    if (kind === "services") {
      if (request.method === "DELETE") {
        this.#deleteWorker(name);
        return null;
      }
      return {
        default_environment: {
          environment: "production",
          script: { tag: "tag", tags: [], last_deployed_from: "cf" },
        },
      };
    }
    if (kind === "workers" && rest === "") {
      if (request.method === "DELETE") {
        this.#deleteWorker(name);
        return null;
      }
      return {
        id: name,
        name,
        subdomain: { enabled: true, previews_enabled: false },
      };
    }
    if (kind === "workers" && rest.startsWith("versions")) {
      const given = rest.slice("versions".length).replace(/^\//, "");
      if (given === "") {
        return {
          items: worker.versions.map((version) =>
            this.#versionResponse(name, version)
          ),
        };
      }
      const wanted = given === "latest" ? live.id : given;
      const version = worker.versions.find(({ id }) => id === wanted);
      if (!version) throw new Refusal(404, 10021, "No such version.");
      return this.#versionResponse(name, version);
    }
    if (kind === "workers" && rest === "deployments") {
      return { deployments: [] };
    }
    if (kind === "workers" && rest === "subdomain") {
      return { enabled: true, previews_enabled: false };
    }
    if (rest === "deployments") {
      const deployment = {
        id: live.id,
        source: "cf",
        strategy: "percentage",
        created_on: live.createdAt,
        author_email: "a@example.invalid",
        versions: [{ version_id: live.id, percentage: 100 }],
      };
      return { deployments: [deployment] };
    }
    if (rest.startsWith("versions/")) {
      const wanted = rest.slice("versions/".length);
      const version = worker.versions.find(({ id }) =>
        wanted === "latest" ? id === live.id : id === wanted
      );
      if (!version) throw new Refusal(404, 10021, "No such version.");
      return this.#versionResponse(name, version);
    }
    if (rest === "subdomain") return { enabled: true, previews_enabled: false };
    if (rest === "references") return { services: { incoming: [] } };
    if (rest === "secrets") {
      return live.metadata.bindings
        .filter(({ type }) => type === "secret_text")
        .map(({ name: bindingName, type }) => ({
          name: bindingName,
          type,
        }));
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
    if (rest === "settings" || rest === "script-settings") {
      if (rest === "settings") {
        return {
          bindings: live.metadata.bindings,
          compatibility_date: "2026-12-10",
          compatibility_flags: ["nodejs_compat", "experimental"],
        };
      }
      return {};
    }
    if (rest === "routes" || rest === "schedules") return [];
    return this.#unknown(request.method, path);
  }

  #deleteWorker(name: string): void {
    this.workers.delete(name);
    for (const [key, id] of this.#namespaces) {
      if (key.startsWith(`${name}:`)) {
        this.#namespaces.delete(key);
        this.#namespaceList.delete(id);
      }
    }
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
    for (const className of Object.keys(version.metadata.exports ?? {})) {
      this.#namespaceId(name, className);
    }
    return {
      version_id: version.id,
      tag: version.id,
      etag: version.id,
      deployment_id: version.id,
      startup_time_ms: 1,
      default_environment: "production",
      has_preview: true,
      ...this.#versionResponse(name, version),
    };
  }

  #store(name: string, metadata: FakeVersion["metadata"]): FakeVersion {
    const worker: FakeWorker = this.workers.get(name) ?? { versions: [] };
    const { keep_bindings: keep = [], ...rest } = metadata;
    const given = new Set(
      rest.bindings.map(({ name: bindingName }) => bindingName),
    );
    const kept = (worker.versions.at(-1)?.metadata.bindings ?? [])
      .filter(({ name: bindingName, type }) =>
        keep.includes(type) && !given.has(bindingName)
      );
    metadata = { ...rest, bindings: [...rest.bindings, ...kept] };
    const version = {
      id: this.nextVersionId ?? crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      metadata,
    };
    worker.versions.push(version);
    this.workers.set(name, worker);
    return version;
  }

  async #registryRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const login = `Basic ${btoa(`${REGISTRY_USER}:${REGISTRY_PASSWORD}`)}`;
    if (request.headers.get("Authorization") !== login) {
      return new Response("", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="registry"' },
      });
    }
    if (url.pathname === "/v2/") return Response.json({});
    if (url.pathname === "/v2/gc/layers") return Response.json({});
    if (url.pathname === "/v2/_catalog") {
      return Response.json({ repositories: this.imageTags });
    }
    const [, repository, kind, reference] =
      /^\/v2\/(.+)\/(blobs|manifests)\/(.+)$/.exec(url.pathname) ?? [];
    if (kind === "manifests" && repository && reference) {
      const tagged = `${repository}:${reference}`;
      if (method === "PUT") {
        const body = new Uint8Array(await request.arrayBuffer());
        const digest = `sha256:${
          createHash("sha256").update(body).digest("hex")
        }`;
        this.#manifests.set(digest, {
          type: request.headers.get("Content-Type") ?? "",
          body,
        });
        if (!reference.startsWith("sha256:")) {
          this.#tags.set(tagged, digest);
        }
        return new Response("", {
          status: 201,
          headers: { "Docker-Content-Digest": digest },
        });
      }
      const digest = this.#tags.get(tagged) ??
        (reference.startsWith("sha256:") ? reference : undefined);
      const manifest = digest === undefined
        ? undefined
        : this.#manifests.get(digest);
      if (manifest === undefined || digest === undefined) {
        return Response.json({ errors: [] }, { status: 404 });
      }
      if (method === "DELETE") {
        if (this.#tags.get(tagged) !== undefined) this.#tags.delete(tagged);
        else {
          for (const [key, value] of this.#tags) {
            if (value === digest) this.#tags.delete(key);
          }
        }
        return new Response("", { status: 202 });
      }
      return new Response(
        method === "HEAD" ? null : new Uint8Array(manifest.body),
        {
          headers: {
            "Content-Type": manifest.type,
            "Content-Length": String(manifest.body.length),
            "Docker-Content-Digest": digest,
          },
        },
      );
    }
    return this.#unknown(method, url.pathname);
  }
}
