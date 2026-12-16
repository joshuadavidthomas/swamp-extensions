// SPDX-License-Identifier: MIT
/** Recorded provider usage schemas. @module */
import { z } from "npm:zod@4.4.3";

const Timestamp = z.iso.datetime({ offset: true });
const UsageBucket = z.object({
  start: Timestamp,
  end: Timestamp,
  last_recorded_at: Timestamp.nullable(),
  sprite_ref: z.string().optional().describe(
    "Present for one Sprite and for a per-Sprite breakdown.",
  ),
  cpu_time_sec: z.number(),
  reserved_memory_byte_sec: z.number(),
  hot_storage_byte_sec: z.number(),
  storage_byte_sec: z.number(),
  suspend_storage_byte_sec: z.number().nullable().describe(
    "Null when observations do not cover the whole bucket.",
  ),
  image_storage_byte_sec: z.number().optional().describe(
    "Present only on organization totals.",
  ),
  storage_request_attempts: z.number(),
  storage_read_requests: z.number(),
  storage_write_requests: z.number(),
  storage_delete_requests: z.number(),
  network_ingress_bytes: z.number(),
  network_egress_bytes: z.number(),
  storage_ingress_bytes: z.number(),
  storage_egress_bytes: z.number(),
});
export const Usage = z.object({
  start: Timestamp,
  end: Timestamp,
  interval: z.string().nullable(),
  partial: z.boolean().describe(
    "True when the totals are incomplete: recent usage is not settled yet, or measurements are missing.",
  ),
  usage: z.array(UsageBucket),
});
export const UsageSprites = z.object({
  start: Timestamp,
  end: Timestamp,
  sprite_refs: z.array(z.string()).describe(
    "Sprites with recorded usage in the period, including deleted ones.",
  ),
});
