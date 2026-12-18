/**
 * A stand-in for Cloudflare's API and image registry, with the calls that the
 * pinned `cf` makes to deploy and delete a Worker with a container. It keeps
 * what a deployment creates, and no image layers.
 */

import { createHash } from "node:crypto";
import type { JsonValue } from "../extensions/behaviors/_lib/schemas.ts";

type Binding = {
  type: string;
  name: string;
  text?: string;
  class_name?: string;
};

type Application = {
  id: string;
  name: string;
  scheduling_policy: string;
  durable_objects: { namespace_id: string };
};

type Worker = {
  bindings: Binding[];
  /** The images and instance settings of its container classes. */
  containers?: JsonValue;
  classes: string[];
};

/** One request that changed something. */
export interface Change {
  method: string;
  path: string;
}

const id = () => crypto.randomUUID().replaceAll("-", "");

export function startCloudflareServer(options: {
  accountId: string;
  apiToken: string;
  /** Where the fake says that Workers are. */
  workerUrl: string;
  cert: string;
  key: string;
}) {
  const { accountId, apiToken } = options;
  const workers = new Map<string, Worker>();
  const applications = new Map<string, Application>();
  const namespaces = new Map<string, { script: string; class: string }>();
  const manifests = new Map<string, { type: string; body: Uint8Array }>();
  const tags = new Map<string, string>();
  const blobs = new Map<string, number>();
  const changes: Change[] = [];
  /** Calls this fake has no answer for. */
  const unknown: string[] = [];
  const registryPassword = id();

  const ok = (result: JsonValue, info?: JsonValue) =>
    Response.json({
      success: true,
      errors: [],
      messages: [],
      result,
      result_info: info,
    });
  const fail = (status: number, code: number, message: string) =>
    Response.json(
      { success: false, errors: [{ code, message }], messages: [] },
      { status },
    );

  async function upload(name: string, request: Request): Promise<Response> {
    const form = await request.formData();
    const part = form.get("metadata");
    const metadata = JSON.parse(
      part instanceof File ? await part.text() : String(part),
    );
    const exported: string[] = Object.keys(metadata.exports ?? {});
    const known = workers.get(name);
    workers.set(name, {
      bindings: metadata.bindings,
      containers: metadata.containers,
      classes: exported,
    });
    for (const className of exported) {
      const exists = [...namespaces.values()]
        .some((item) => item.script === name && item.class === className);
      if (!exists) namespaces.set(id(), { script: name, class: className });
    }
    return ok({
      startup_time_ms: 1,
      deployment_id: id(),
      default_environment: "production",
      tag: id(),
      has_preview: !known,
      ...versionOf(name),
    });
  }

  const versionOf = (name: string) => {
    const bindings = (workers.get(name)?.bindings ?? []).map((binding) => ({
      ...binding,
      namespace_id: [...namespaces]
        .find(([, item]) =>
          item.script === name && item.class === binding.class_name
        )?.[0],
    }));
    return {
      id: "00000000-0000-4000-8000-000000000001",
      number: 1,
      metadata: {},
      bindings,
      env: Object.fromEntries(
        bindings.map(({ name, ...binding }) => [name, binding]),
      ),
      resources: {
        script: {},
        script_runtime: { containers: workers.get(name)?.containers },
        bindings,
      },
    };
  };

  async function api(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const path = url.pathname.replace("/client/v4", "");
    if (method !== "GET") changes.push({ method, path });
    if (request.headers.get("Authorization") !== `Bearer ${apiToken}`) {
      return fail(403, 10000, "Authentication error");
    }
    const prefix = `/accounts/${accountId}`;
    if (!path.startsWith(prefix)) return nothing(method, path);
    const [area, kind, name, ...rest] = path.slice(prefix.length + 1)
      .split("/");
    const route = `${method} ${[area, kind].join("/")}`;
    const deeper = rest.join("/");

    switch (route) {
      case "GET workers/subdomain":
        return ok({ subdomain: "example" });
      case "GET workers/durable_objects":
        return ok(
          [...namespaces].map(([id, item]) => ({
            id,
            name: `${item.script}_${item.class}`,
            use_sqlite: true,
            ...item,
          })),
        );
      case "GET workers/services": {
        const worker = workers.get(name);
        if (!worker) return fail(404, 10090, "This Worker does not exist");
        if (deeper.endsWith("bindings")) return ok(worker.bindings);
        return ok({
          id: name,
          default_environment: {
            environment: "production",
            script: { id: name, tag: "tag", last_deployed_from: "cf" },
          },
        });
      }
      case "GET workers/scripts": {
        const worker = workers.get(name);
        if (!worker) return fail(404, 10007, "This Worker does not exist");
        if (deeper === "settings") return ok({ bindings: worker.bindings });
        if (deeper === "secrets") {
          return ok(
            worker.bindings.filter(({ type }) => type === "secret_text"),
          );
        }
        if (deeper === "deployments") return ok({ deployments: [] });
        if (deeper === "subdomain") {
          return ok({ enabled: true, previews_enabled: false });
        }
        if (deeper.startsWith("versions/")) return ok(versionOf(name));
        if (deeper === "versions") return ok({ items: [versionOf(name)] });
        return nothing(method, path);
      }
      case "PUT workers/scripts":
        return await upload(name, request);
      case "POST workers/scripts":
        if (deeper === "versions") return await upload(name, request);
        if (deeper === "deployments") return ok({ id: id() });
        if (deeper === "subdomain") {
          return ok({ enabled: true, previews_enabled: false });
        }
        return nothing(method, path);
      case "PATCH workers/scripts":
        return ok({});
      case "DELETE workers/scripts": {
        if (!workers.delete(name)) return fail(404, 10007, "not found");
        for (const [id, { script }] of namespaces) {
          if (script === name) namespaces.delete(id);
        }
        return ok(null);
      }
      case "GET workers/workers": {
        if (!name) {
          return ok(
            [...workers].map(([workerName]) => ({
              id: workerName,
              name: workerName,
              script: workerName,
              preview: undefined,
              dispatch_namespace: undefined,
            })),
            {
              page: 1,
              per_page: 1000,
              total_pages: workers.size === 0 ? 0 : 1,
              total_count: workers.size,
            },
          );
        }
        const worker = workers.get(name);
        if (!worker) return fail(404, 10007, "This Worker does not exist");
        if (deeper === "versions/latest") return ok(versionOf(name));
        if (deeper === "versions") {
          return ok({ items: [versionOf(name)] });
        }
        return ok({
          id: name,
          name,
          subdomain: { enabled: true, previews_enabled: false },
        });
      }
      case "PATCH workers/workers":
        return ok({
          id: name,
          name,
          subdomain: { enabled: true, previews_enabled: false },
        });
      case "DELETE workers/workers": {
        if (!name || !workers.delete(name)) {
          return fail(404, 10007, "This Worker does not exist");
        }
        for (const [id, { script }] of namespaces) {
          if (script === name) namespaces.delete(id);
        }
        return ok(null);
      }
      case "GET containers/me":
        return ok({
          account_id: accountId,
          external_account_id: accountId,
          legacy_identity: "",
          capabilities: [],
          limits: {
            account_id: accountId,
            vcpu_per_deployment: 4,
            memory_mib_per_deployment: 12_288,
            memory_per_deployment: "12GiB",
            disk_per_deployment: "20GB",
            disk_mb_per_deployment: 20_000,
            total_vcpu: 1500,
            total_memory_mib: 6_000_000,
            node_group: "metal",
            ipv4s: 0,
            network_modes: ["public"],
            total_disk_mb: 30_000_000,
          },
          locations: [],
          defaults: {
            vcpus: 1,
            memory_mib: 256,
            memory: "256MiB",
            disk_mb: 2000,
          },
        });
      case "GET containers/applications": {
        if (!name) return ok([...applications.values()]);
        const application = applications.get(name);
        return application
          ? ok(application)
          : fail(404, 1000, "APPLICATION_NOT_FOUND");
      }
      case "POST containers/applications": {
        const body = await request.json();
        const application = { ...body, id: body.durable_objects.namespace_id };
        applications.set(application.id, application);
        return ok(application);
      }
      case "PATCH containers/applications":
        return ok({ ...applications.get(name), ...await request.json() });
      case "DELETE containers/applications":
        return applications.delete(name)
          ? ok({})
          : fail(404, 1000, "APPLICATION_NOT_FOUND");
      case "POST containers/registries":
        return ok({
          account_id: accountId,
          registry_host: url.host,
          username: "v1",
          password: registryPassword,
        });
      default:
        if (path.includes("/containers/") && path.includes("prepar")) {
          return ok({ status: "ready", image: "" });
        }
        return nothing(method, path);
    }
  }

  function nothing(method: string, path: string): Response {
    unknown.push(`${method} ${path}`);
    return fail(404, 7003, `The fake has no ${method} ${path}`);
  }

  /** The parts of the registry protocol that `docker push` and `cf` use. */
  async function registry(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const login = `Basic ${btoa(`v1:${registryPassword}`)}`;
    if (request.headers.get("Authorization") !== login) {
      return new Response("", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="registry"' },
      });
    }
    if (url.pathname === "/v2/") return Response.json({});
    if (url.pathname === "/v2/gc/layers") return Response.json({});
    if (url.pathname === "/v2/_catalog") {
      const repositories: Record<string, string[]> = {};
      for (const reference of tags.keys()) {
        const [repository, tag] = reference.split(":");
        (repositories[repository] ??= []).push(tag);
      }
      return Response.json({ repositories });
    }
    const [, repository, kind, reference] =
      /^\/v2\/(.+)\/(blobs|manifests)\/(.+)$/.exec(url.pathname) ?? [];
    if (kind === "blobs") return await blob(request, url, repository);
    if (kind !== "manifests") return nothing(method, url.pathname);

    const tagged = `${repository}:${reference}`;
    if (method === "PUT") {
      const body = new Uint8Array(await request.arrayBuffer());
      const digest = `sha256:${
        createHash("sha256").update(body).digest("hex")
      }`;
      manifests.set(digest, {
        type: request.headers.get("Content-Type") ?? "",
        body,
      });
      if (!reference.startsWith("sha256:")) {
        tags.set(tagged, digest);
        changes.push({ method: "PUSH", path: tagged });
      }
      return new Response("", {
        status: 201,
        headers: { "Docker-Content-Digest": digest },
      });
    }
    const digest = tags.get(tagged) ?? reference;
    const manifest = manifests.get(digest);
    if (!manifest) return Response.json({ errors: [] }, { status: 404 });
    if (method === "DELETE") {
      for (const [name, value] of tags) if (value === digest) tags.delete(name);
      changes.push({ method: "DELETE IMAGE", path: tagged });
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

  async function blob(
    request: Request,
    url: URL,
    repository: string,
  ): Promise<Response> {
    const { method } = request;
    const last = url.pathname.split("/").at(-1)!;
    if (method === "HEAD") {
      const size = blobs.get(last);
      return new Response(null, {
        status: size === undefined ? 404 : 200,
        headers: {
          "Content-Length": String(size ?? 0),
          "Docker-Content-Digest": last,
        },
      });
    }
    const location = `/v2/${repository}/blobs/uploads/${last || id()}`;
    let size = Number(url.searchParams.get("size") ?? 0);
    for await (const chunk of request.body ?? []) size += chunk.length;
    const digest = url.searchParams.get("digest");
    if (digest) blobs.set(digest, size);
    return new Response("", {
      status: digest ? 201 : 202,
      headers: digest
        ? { "Docker-Content-Digest": digest, Location: location }
        : {
          Location: `${location}?size=${size}`,
          Range: `0-${Math.max(size - 1, 0)}`,
        },
    });
  }

  const logged =
    (handler: (request: Request) => Promise<Response>) =>
    async (request: Request) => {
      const response = await handler(request);
      if (Deno.env.get("PROOF_DEBUG")) {
        const { pathname, search } = new URL(request.url);
        console.error(
          `[cloudflare] ${request.method} ${pathname}${search} ${response.status}`,
        );
      }
      return response;
    };

  const quiet = { hostname: "127.0.0.1", port: 0, onListen: () => {} };
  const apiServer = Deno.serve(quiet, logged(api));
  const registryServer = Deno.serve(
    { ...quiet, cert: options.cert, key: options.key },
    logged(registry),
  );

  return {
    apiUrl: `http://127.0.0.1:${apiServer.addr.port}/client/v4`,
    registry: `localhost:${registryServer.addr.port}`,
    workers,
    applications,
    tags,
    changes,
    unknown,
    async stop() {
      await Promise.all([apiServer.shutdown(), registryServer.shutdown()]);
    },
  };
}
