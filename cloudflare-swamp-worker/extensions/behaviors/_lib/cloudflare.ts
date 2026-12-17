// SPDX-License-Identifier: MIT
/**
 * The few calls of Cloudflare's API that find out what a deployment consists
 * of and remove it. `wrangler delete` leaves the container application, which
 * can go on running containers.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { CloudflareError } from "./errors.ts";
import { APP, type JsonValue } from "./schemas.ts";

/** Cloudflare's API. */
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const PER_PAGE = 100;

/** How to reach one account. */
export interface CloudflareOptions {
  baseUrl: string;
  accountId: string;
  /** A bearer token. Give this or `apiKey`. */
  apiToken?: string;
  /** A global API key and the email it belongs to. Give this or `apiToken`. */
  apiKey?: { key: string; email: string };
  timeoutMs: number;
  signal: AbortSignal;
}

const EnvelopeSchema = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  errors: z.array(z.object({
    code: z.number().optional(),
    message: z.string(),
  })).nullish(),
});

const SettingsSchema = z.object({
  bindings: z.array(z.object({
    type: z.string(),
    name: z.string().optional(),
    text: z.string().optional(),
  })).nullish(),
});

const NamespacesSchema = z.array(z.object({
  id: z.string(),
  script: z.string().nullish(),
}));

const ApplicationsSchema = z.array(z.object({
  id: z.string(),
  name: z.string(),
  durable_objects: z.object({ namespace_id: z.string() }).nullish(),
}));

/** Who a Worker belongs to. */
export type Ownership = "missing" | "ours" | "foreign";

/** A container application of a Worker. */
export interface ContainerApplication {
  id: string;
  name: string;
}

/** One account's API. */
export class CloudflareClient {
  constructor(private readonly options: CloudflareOptions) {}

  /** Tell whether a Worker is a pool app, by a variable that `deploy` sets. */
  async ownership(appName: string): Promise<Ownership> {
    const path = `/workers/scripts/${appName}/settings`;
    const settings = await this.#call("GET", path, SettingsSchema);
    if (!settings) return "missing";
    const ours = settings.bindings?.some(({ type, name, text }) =>
      type === "plain_text" && name === "APP" && text === APP
    );
    return ours ? "ours" : "foreign";
  }

  /** Find a Worker's container applications through its Durable Objects. */
  async applications(appName: string): Promise<ContainerApplication[]> {
    const namespaces = new Set<string>();
    for (let page = 1;; page++) {
      const path =
        `/workers/durable_objects/namespaces?page=${page}&per_page=${PER_PAGE}`;
      const found = await this.#call("GET", path, NamespacesSchema) ?? [];
      for (const { id, script } of found) {
        if (script === appName) namespaces.add(id);
      }
      if (found.length < PER_PAGE) break;
    }
    const path = "/containers/applications";
    return (await this.#call("GET", path, ApplicationsSchema) ?? [])
      .filter(({ durable_objects }) =>
        durable_objects && namespaces.has(durable_objects.namespace_id)
      )
      .map(({ id, name }) => ({ id, name }));
  }

  /** Delete a container application with all its containers. */
  async deleteApplication(id: string): Promise<void> {
    await this.#call("DELETE", `/containers/applications/${id}`, z.unknown());
  }

  /** Delete a Worker with its Durable Objects. */
  async deleteWorker(appName: string): Promise<void> {
    const path = `/workers/scripts/${appName}?force=true`;
    await this.#call("DELETE", path, z.unknown());
  }

  /** Undefined when there is no such thing. */
  async #call<S extends z.ZodType>(
    method: string,
    path: string,
    schema: S,
  ): Promise<z.output<S> | undefined> {
    const { baseUrl, accountId, apiToken, apiKey, timeoutMs, signal } =
      this.options;
    const headers: Record<string, string> = apiToken
      ? { Authorization: `Bearer ${apiToken}` }
      : apiKey
      ? { "X-Auth-Email": apiKey.email, "X-Auth-Key": apiKey.key }
      : {};
    const what = `${method} ${path.replace(/\?.*/, "")}`;
    let status: number, text: string;
    try {
      const response = await fetch(
        `${baseUrl}/accounts/${accountId}${path}`,
        {
          method,
          headers,
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        },
      );
      status = response.status;
      text = await response.text();
    } catch (error) {
      signal.throwIfAborted();
      throw new CloudflareError(
        `Cloudflare did not answer ${what}: ${this.#clean(String(error))}`,
      );
    }
    if (status === 404) return undefined;
    const body = EnvelopeSchema.safeParse(parseJson(text)).data;
    if (!body?.success) {
      const reason = body?.errors?.map(({ message }) => message).join("; ");
      throw new CloudflareError(
        `Cloudflare refused ${what} (${status}): ${
          this.#clean(reason || "no reason given")
        }${
          status === 401 || status === 403
            ? " The API token needs the permissions named in the README."
            : ""
        }`,
      );
    }
    const parsed = schema.safeParse(body.result);
    if (!parsed.success) {
      throw new CloudflareError(`Cloudflare's answer to ${what} is not valid.`);
    }
    return parsed.data;
  }

  #clean(text: string): string {
    const secrets = [
      this.options.apiToken,
      this.options.apiKey?.key,
    ].filter((secret): secret is string => secret !== undefined);
    return secrets.reduce(
      (clean, secret) => clean.replaceAll(secret, "[redacted]"),
      text,
    ).slice(0, 500);
  }
}

function parseJson(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}
