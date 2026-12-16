// SPDX-License-Identifier: MIT
/** Organization connector schemas and collection read; credentials are excluded. @module */
import { z } from "npm:zod@4.4.3";

/** A policy to send. Dropping a misspelled blocked_endpoints would leave those paths open, so unknown keys are errors. */
export const AccessPolicySchema = z.strictObject({
  allow_all: z.boolean().optional().describe(
    "Grant every Sprite access; this overrides sprite_labels and name_prefix.",
  ),
  sprite_labels: z.array(z.string()).optional().describe(
    "Require every listed Sprite label.",
  ),
  name_prefix: z.string().optional().describe(
    "Require Sprite names to start with this prefix.",
  ),
  allowed_endpoints: z.array(z.string()).optional(),
  blocked_endpoints: z.array(z.string()).optional().describe(
    "Provider paths denied before allowed_endpoints are evaluated.",
  ),
}).describe(
  "Complete connector access policy. An empty policy denies every Sprite.",
);

export const ConnectionSchema = z.object({
  id: z.string(),
  provider: z.string(),
  provider_account_id: z.string().nullable(),
  provider_account_name: z.string().nullish(),
  scopes: z.string().nullish(),
  connection_type: z.enum([
    "oauth",
    "api_key",
    "provisioned",
    "internal",
    "object_store",
    "platform",
    "network",
  ]).optional(),
  // Reads keep fields this extension does not know, so a policy is never shown as broader than it is.
  access_policy: z.looseObject(AccessPolicySchema.shape).optional(),
  provider_info: z.record(z.string(), z.json()).optional(),
  user_id: z.string().nullish(),
  // swamp-quality-ignore credentials-sensitive-field: ISO timestamp of token expiry, not a credential
  token_expires_at: z.iso.datetime({ offset: true }).meta({ sensitive: false })
    .nullish(),
  inserted_at: z.iso.datetime({ offset: true }).optional(),
  updated_at: z.iso.datetime({ offset: true }).optional(),
  usage_snippet: z.string().optional(),
  notes: z.array(z.object({
    title: z.string().nullish(),
    body: z.string(),
  })).optional(),
  sprite_count: z.number().int().nonnegative().optional().describe(
    "Sprites the access policy admits; present in lists.",
  ),
});

export const ConnectionResponseSchema = z.object({
  connection: ConnectionSchema,
});

export const ConnectionsResponseSchema = z.object({
  connections: z.array(ConnectionSchema),
});

export const CustomApiTestSchema = z.object({
  status: z.enum(["ok", "error"]),
  message: z.string(),
  latency_ms: z.number().int().nullish(),
});

export const ConnectionBalanceSchema = z.object({
  usage_usd: z.number(),
  limit_usd: z.number().nullish(),
  remaining_usd: z.number().nullish(),
  disabled: z.boolean(),
  key_hash: z.string().describe("Provider identifier of the managed key."),
});

const UsageSeries = z.array(z.object({
  ts: z.number().int().describe("Bucket start as a Unix timestamp in seconds."),
  usd: z.number(),
}));
export const ConnectionUsageSchema = z.object({
  daily_usd: z.number().nullish(),
  weekly_usd: z.number().nullish(),
  monthly_usd: z.number().nullish(),
  daily_series: UsageSeries,
  weekly_series: UsageSeries,
  monthly_series: UsageSeries,
  model_breakdown: z.array(z.object({ model: z.string(), usd: z.number() })),
});
