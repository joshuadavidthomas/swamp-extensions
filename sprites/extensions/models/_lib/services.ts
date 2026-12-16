// SPDX-License-Identifier: MIT
/** Sprite service protocol schemas and streaming. @module */
import { isDeepStrictEqual } from "node:util";
import { z } from "npm:zod@4.4.3";
import { type Context, Environment, ndjson, requireComplete } from "./core.ts";

const ServiceState = z.object({
  name: z.string(),
  status: z.enum(["stopped", "starting", "running", "stopping", "failed"]),
  pid: z.number().int().optional(),
  started_at: z.string().optional(),
  error: z.string().optional(),
  restart_count: z.number().int().nonnegative().optional(),
  next_restart_at: z.string().optional(),
});
export const Service = z.object({
  name: z.string(),
  cmd: z.string(),
  args: z.array(z.string()).nullable(),
  env: Environment.optional(),
  dir: z.string().optional(),
  needs: z.array(z.string()).nullable(),
  http_port: z.number().int().nullable().optional(),
  state: ServiceState.nullish(),
});
const Timestamp = z.number().int();
const ServiceEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stdout"),
    data: z.string().default("").meta({ sensitive: true }),
    timestamp: Timestamp,
  }),
  z.object({
    type: z.literal("stderr"),
    data: z.string().default("").meta({ sensitive: true }),
    timestamp: Timestamp,
  }),
  z.object({
    type: z.literal("error"),
    data: z.string().default("").meta({ sensitive: true }),
    timestamp: Timestamp,
  }),
  z.object({
    type: z.literal("exit"),
    exit_code: z.number().int().optional(),
    timestamp: Timestamp,
  }),
  z.object({ type: z.literal("started"), timestamp: Timestamp }),
  z.object({ type: z.literal("stopping"), timestamp: Timestamp }),
  z.object({
    type: z.literal("stopped"),
    exit_code: z.number().int().optional(),
    timestamp: Timestamp,
  }),
  z.object({
    type: z.literal("complete"),
    timestamp: Timestamp,
    log_files: z.record(z.string(), z.string()).optional(),
  }),
]);
/** A put answers with this JSON object, not a stream, when the service already runs its command. */
const ServiceAlreadyRunning = z.object({
  message: z.string(),
  name: z.string(),
});
export const ServiceSpec = z.object({
  cmd: z.string().min(1),
  args: z.array(z.string()).optional().default([]),
  env: Environment.optional(),
  dir: z.string().optional(),
  needs: z.array(z.string()).optional().default([]),
  http_port: z.number().int().nullable().optional(),
});
export const Services = z.object({ services: z.array(Service) });
export const ServiceEvents = z.object({
  events: z.array(ServiceEvent),
  truncated: z.boolean().describe(
    "True for service log reads, which observe a bounded portion of logs; false for completed operation progress, including operations with a duration.",
  ),
  message: z.string().optional().describe(
    "Provider message when a put changed nothing because the service already runs this command; events is then empty.",
  ),
});

/**
 * Explain which requested fields a put left unapplied. The API skips the whole change when
 * the service already runs the requested command, even if other fields differ. Only field
 * names are reported because env may hold secrets.
 */
export function unappliedChange(
  requested: z.output<typeof ServiceSpec>,
  saved: z.input<typeof Service>,
): string | undefined {
  const fields = {
    cmd: [requested.cmd, saved.cmd],
    args: [requested.args, saved.args ?? []],
    env: [requested.env ?? {}, saved.env ?? {}],
    // An omitted dir may be reported back as the provider's default.
    dir: [requested.dir ?? saved.dir, saved.dir],
    needs: [requested.needs, saved.needs ?? []],
    http_port: [requested.http_port ?? null, saved.http_port ?? null],
  };
  const differing = Object.entries(fields).filter(([, [want, have]]) =>
    !isDeepStrictEqual(want, have)
  ).map(([name]) => name);
  return differing.length
    ? `is already running its command, so the API did not apply the change to ${
      differing.join(", ")
    }. Delete the service, then put it again.`
    : undefined;
}

export async function serviceStream(
  ctx: Context,
  methodName: string,
  path: string,
  options: NonNullable<Parameters<typeof ndjson>[4]>,
  kind: "startup" | "logs" | "progress",
): Promise<z.input<typeof ServiceEvents>> {
  const lines = await ndjson(
    ctx,
    methodName,
    path,
    methodName === "PUT"
      ? z.union([ServiceEvent, ServiceAlreadyRunning])
      : ServiceEvent,
    options,
  );
  const events: z.output<typeof ServiceEvent>[] = [];
  for (const line of lines) {
    if ("type" in line) events.push(line);
    else if (lines.length === 1) {
      return { events: [], truncated: false, message: line.message };
    } else {
      throw new Error(`Sprites ${path} returned an invalid progress event.`);
    }
  }
  if (kind === "startup") {
    const exited = events.find(
      (
        event,
      ): event is Extract<z.output<typeof ServiceEvent>, { type: "exit" }> =>
        event.type === "exit",
    );
    if (exited) {
      throw new Error(
        `Sprite service exited during startup with code ${
          exited.exit_code ?? "unknown"
        }; inspect its service logs before retrying.`,
      );
    }
  }
  return { events: requireComplete(events, path), truncated: kind === "logs" };
}
