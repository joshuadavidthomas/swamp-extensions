// SPDX-License-Identifier: MIT
/** Sprite network, privilege, and resource policy schemas. @module */
import { z } from "npm:zod@4.4.3";

/** Policies as the API reports them: unrecognized fields are kept, never hidden. */
export const NetworkPolicy = z.looseObject({
  rules: z.array(z.looseObject({
    domain: z.string().optional(),
    action: z.string().optional(),
    include: z.string().optional(),
  })),
});
export const PrivilegesPolicy = z.looseObject({
  profile: z.string().optional(),
  devices: z.array(z.string()).optional(),
  noNewPrivileges: z.boolean().optional(),
});
export const ResourcesPolicy = z.looseObject({
  memory: z.looseObject({
    limit_mb: z.number(),
    autoscale: z.boolean().optional(),
  }).optional(),
});

/** Policies to send. Dropping an unknown key could grant more than intended, so it is an error instead. */
export const NetworkRuleInput = z.strictObject({
  domain: z.string().optional(),
  action: z.enum(["allow", "deny"]).optional(),
  include: z.string().optional(),
}).refine(
  (rule) => !(rule.domain !== undefined && rule.include !== undefined),
  { message: "A network rule cannot contain both domain and include." },
);
export const NetworkPolicyInput = z.strictObject({
  rules: z.array(NetworkRuleInput),
});
export const PrivilegesPolicyInput = z.strictObject({
  profile: z.enum(["", "minimal", "standard", "privileged"]).optional(),
  devices: z.array(z.string()).optional(),
  noNewPrivileges: z.boolean().optional(),
});
export const ResourcesPolicyInput = z.strictObject({
  memory: z.strictObject({
    limit_mb: z.number().positive(),
    autoscale: z.boolean().optional(),
  }).optional(),
});
