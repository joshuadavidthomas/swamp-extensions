// SPDX-License-Identifier: MIT
/**
 * The parts of Cloudflare's API that Wrangler calls to deploy, inspect, and
 * delete the app, kept in memory. The real Wrangler runs against them, so a
 * deployment is tested without an account. They run nothing that is uploaded.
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

/** What Wrangler gets back after uploading a version. */
interface Uploaded {
  id: string;
  tag: string;
  etag: string;
  deployment_id: string;
  startup_time_ms: number;
}

/** A stand-in for `https://api.cloudflare.com/client/v4`. */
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

  async #answer(request: Request, path: string): Promise<unknown> {
    const account = `/accounts/${ACCOUNT_ID}`;
    if (path === `${account}/workers/subdomain`) return { subdomain: "fake" };
    if (path === `${account}/workers/durable_objects/namespaces`) {
      return [...this.workers].flatMap(([script]) => [{
        id: crypto.randomUUID().replaceAll("-", ""),
        script,
        class: "PiAgent",
        name: `${script}_PiAgent`,
        use_sqlite: true,
      }]);
    }
    if (path === `${account}/storage/kv/namespaces`) return [];
    // Wrangler asks for container applications even when the Worker has none.
    if (path === `${account}/containers/applications`) return [];
    if (path.startsWith(`${account}/workers/tails/by-consumer/`)) return [];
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
    const worker: FakeWorker = this.workers.get(name) ?? { versions: [] };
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
    this.workers.set(name, worker);
    return version;
  }
}
