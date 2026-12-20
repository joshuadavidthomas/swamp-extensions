// SPDX-License-Identifier: MIT
/**
 * Cloudflare resource operations through the project's `cf` command. `cf`
 * resolves the account and login itself; this module runs it, reads its JSON
 * answers, and reports failures with secrets redacted.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { CloudflareError, CommandError } from "./errors.ts";
import { APP, type JsonValue } from "./schemas.ts";

/** Who a Worker belongs to. */
export type Ownership = "missing" | "ours" | "foreign";

/** A container application of a Worker. */
export interface ContainerApplication {
  id: string;
  name: string;
}

/** An image in the account's registry. */
export interface CfImage {
  name: string;
  tags: string[];
}

/** Runs `npx cf` with the arguments and returns what it printed. */
export type CfRun = (args: string[]) => Promise<string>;

const BindingSchema = z.object({
  type: z.string(),
  name: z.string().optional(),
  text: z.string().optional(),
});
const VersionSchema = z.object({
  bindings: z.array(BindingSchema).nullish(),
});
const ApplicationsSchema = z.array(z.object({
  id: z.string(),
  name: z.string(),
}));
const ImagesSchema = z.array(z.object({
  name: z.string(),
  tags: z.array(z.string()),
}));

/** Remove terminal colors from a program's output. */
function plainText(text: string): string {
  return text.replaceAll(
    new RegExp(String.fromCharCode(27) + String.raw`\[[0-9;]*m`, "g"),
    "",
  );
}

/** Read the JSON that a `cf` command prints. */
export function parseCfJson(stdout: string): JsonValue | undefined {
  const clean = plainText(stdout);
  const start = clean.search(/^[[{]/m);
  if (start < 0) return undefined;
  try {
    return JSON.parse(clean.slice(start)) as JsonValue;
  } catch {
    return undefined;
  }
}

/** What `cf deploy` said it deployed. */
export interface DeployedOutput {
  url: string | undefined;
  versionId: string | undefined;
}

/** Read what `cf deploy` said it deployed. */
export function parseDeployOutput(stdout: string): DeployedOutput {
  const text = plainText(stdout);
  const versionId = /(?:Current|Worker) Version ID:\s*(\S+)/.exec(text)?.[1];
  // cf lists the Worker's addresses after this line. Docker's output before
  // it has addresses of its own, such as a link to its documentation.
  const triggers = /Deployed \S+ triggers/.exec(text);
  const after = triggers ? text.slice(triggers.index) : "";
  const urls = [...after.matchAll(/^\s*(?:[│|]\s*)*(https?:\/\/\S+)\s*$/gm)]
    .map((match) => match[1]?.replace(/\/+$/, ""))
    .filter((url): url is string => url !== undefined);
  const url = urls.find((candidate) => candidate.includes(".workers.dev")) ??
    urls[0];
  return { url, versionId };
}

/** Cloudflare resources of one account, through `npx cf`. */
export class CfClient {
  constructor(private readonly run: CfRun) {}

  /** Tell whether a Worker is a pool app, by a variable that `deploy` sets. */
  async ownership(appName: string): Promise<Ownership> {
    let stdout: string;
    try {
      stdout = await this.run([
        "workers",
        "versions",
        "get",
        "latest",
        "--worker",
        appName,
      ]);
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      if (/404|not found|does not exist|10007/i.test(error.message)) {
        return "missing";
      }
      throw this.#refused(["workers", "versions", "get"], error);
    }
    const parsed = VersionSchema.safeParse(parseCfJson(stdout));
    if (!parsed.success) {
      throw new CloudflareError(
        "Cloudflare's answer to cf workers versions get is not valid.",
      );
    }
    const ours =
      parsed.data.bindings?.some(({ type, name, text }) =>
        type === "plain_text" && name === "APP" && text === APP
      ) ?? false;
    return ours ? "ours" : "foreign";
  }

  /** Container applications with this name. */
  async applications(name: string): Promise<ContainerApplication[]> {
    const stdout = await this.#call([
      "containers",
      "applications",
      "list",
      "--name",
      name,
    ]);
    const parsed = ApplicationsSchema.safeParse(parseCfJson(stdout));
    if (!parsed.success) {
      throw new CloudflareError(
        "Cloudflare's answer to cf containers applications list is not valid.",
      );
    }
    return parsed.data
      .filter((application) => application.name === name)
      .map(({ id, name }) => ({ id, name }));
  }

  /** Every image tag in the account's registry. */
  async images(): Promise<CfImage[]> {
    const stdout = await this.#call(["containers", "images", "list"]);
    const parsed = ImagesSchema.safeParse(parseCfJson(stdout));
    if (!parsed.success) {
      throw new CloudflareError(
        "Cloudflare's answer to cf containers images list is not valid.",
      );
    }
    return parsed.data;
  }

  /** Delete a container application with all its containers. */
  async deleteApplication(id: string): Promise<void> {
    await this.#call(["containers", "applications", "delete", id, "--force"]);
  }

  /** Delete a Worker with its Durable Objects. */
  async deleteWorker(appName: string): Promise<void> {
    await this.#call(["workers", "delete", appName, "--force"]);
  }

  /** Delete an image tag. A missing tag throws the command's error. */
  async deleteImage(reference: string): Promise<void> {
    await this.run(["containers", "images", "delete", reference, "--force"]);
  }

  async #call(args: string[]): Promise<string> {
    try {
      return await this.run(args);
    } catch (error) {
      if (error instanceof CommandError) {
        throw this.#refused(args, error);
      }
      throw error;
    }
  }

  #refused(args: string[], cause: CommandError): CloudflareError {
    const hint = /\b40[13]\b|authentication|unauthorized|forbidden/i.test(
        cause.message,
      )
      ? " The API token needs the permissions named in the README."
      : "";
    return new CloudflareError(
      `Cloudflare refused cf ${
        args.slice(0, 3).join(" ")
      }: ${cause.message}${hint}`,
    );
  }
}
