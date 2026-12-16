// SPDX-License-Identifier: MIT
/** Bounded observation of Sprite status changes across an organization. @module */
import { z } from "npm:zod@4.4.3";
import { type Context, decodeFrame, request } from "./core.ts";
import { SpriteResponse } from "./sprite.ts";

const Organization = z.object({
  name: z.string().nullable(),
  running_limit: z.number().int().nonnegative().nullable(),
  warm_limit: z.number().int().nonnegative().nullable(),
  running: z.number().int().nonnegative(),
  warm: z.number().int().nonnegative(),
  cold: z.number().int().nonnegative(),
});
const SpriteState = z.object({
  name: z.string(),
  status: SpriteResponse.shape.status,
  running_version: z.string().nullish(),
  last_running_at: z.iso.datetime({ offset: true }).nullish(),
  last_warming_at: z.iso.datetime({ offset: true }).nullish(),
  stop_reason: z.object({
    at: z.iso.datetime({ offset: true }).nullish(),
    reason: z.string().optional(),
  }).optional(),
});
const StreamLine = z.union([
  z.object({ type: z.literal("heartbeat"), org: Organization }),
  SpriteState.extend({ type: z.undefined().optional(), org: Organization }),
]);

export const SpriteStreamOutput = z.object({
  organization: Organization.nullable().describe(
    "Organization facts from the last line received; null when none arrived. Its counts cover only the streamed Sprites.",
  ),
  events: z.array(SpriteState).describe(
    "Sprite states in arrival order: first one for each Sprite, then one for each status or version change.",
  ),
  truncated: z.literal(true).describe(
    "True because observation ends at durationMs or maxEvents and covers at most maxSprites Sprites, not at an exhaustive boundary.",
  ),
});

export type SpriteStreamArgs = {
  prefix?: string;
  maxSprites: number;
  durationMs: number;
  maxEvents: number;
};

const STOP = Symbol("observation duration elapsed");

/** Yield complete lines, failing once the received bytes exceed the limit. */
async function* streamLines(
  body: ReadableStream<Uint8Array>,
  limit: number,
): AsyncGenerator<Uint8Array> {
  let pending = new Uint8Array();
  let received = 0;
  for await (const chunk of body) {
    received += chunk.length;
    if (received > limit) {
      throw new Error(
        "Sprite status watch exceeded maxResponseBytes; no result was saved.",
      );
    }
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    let start = 0;
    for (
      let end = joined.indexOf(10);
      end !== -1;
      end = joined.indexOf(10, start)
    ) {
      if (end > start) yield joined.subarray(start, end);
      start = end + 1;
    }
    pending = joined.slice(start);
  }
}

/** timeoutMs bounds opening the stream; durationMs bounds the observation after it opens. */
export async function watchSpriteStates(
  ctx: Context,
  args: SpriteStreamArgs,
): Promise<z.output<typeof SpriteStreamOutput>> {
  const stream = new AbortController();
  const opening = setTimeout(
    () =>
      stream.abort(
        new Error("Sprite status watch exceeded timeoutMs before it opened."),
      ),
    ctx.globalArgs.timeoutMs,
  );
  let duration: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await request(
      {
        signal: AbortSignal.any([ctx.signal, stream.signal]),
        globalArgs: { ...ctx.globalArgs, timeoutMs: 2_147_483_647 },
      },
      "GET",
      "/v1/sprites",
      {
        query: { prefix: args.prefix, max_results: args.maxSprites },
        headers: { accept: "application/x-ndjson" },
      },
    );
    clearTimeout(opening);
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || !contentType.startsWith("application/x-ndjson")) {
      throw new Error(
        "The Sprites API did not return a status stream; no result was saved.",
      );
    }
    const stopped = new Promise<typeof STOP>((resolve) => {
      duration = setTimeout(() => resolve(STOP), args.durationMs);
    });
    const lines = streamLines(response.body, ctx.globalArgs.maxResponseBytes);
    const events: z.output<typeof SpriteState>[] = [];
    let organization: z.output<typeof Organization> | null = null;
    while (events.length < args.maxEvents) {
      const next = await Promise.race([lines.next(), stopped]);
      ctx.signal.throwIfAborted();
      if (next === STOP) break;
      if (next.done) {
        throw new Error(
          "Sprite status watch disconnected before its bounded observation ended.",
        );
      }
      const line = decodeFrame(
        next.value,
        StreamLine,
        "Sprite status watch returned an invalid event.",
      );
      organization = line.org;
      if (line.type !== "heartbeat") events.push(SpriteState.parse(line));
    }
    return { organization, events, truncated: true };
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(opening);
    clearTimeout(duration);
    // Closes the connection; the server otherwise keeps the stream open.
    stream.abort();
  }
}
