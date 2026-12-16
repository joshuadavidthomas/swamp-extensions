// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { withMockedFetch } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { model as organization } from "../organization.ts";
import {
  globalArgs,
  json,
  type JsonValue,
  noContent,
  registerRouteCases,
  type RouteCase,
  runnable,
  testContext,
} from "./test_support.ts";

const routeCases: RouteCase[] = [
  {
    name: "getNetworkPolicy",
    args: {},
    httpMethod: "GET",
    path: "/v1/sprites/demo%20sprite/policy/network",
    response: json({ rules: [{ action: "allow", domain: "example.com" }] }),
    output: "getNetworkPolicy",
  },
  {
    name: "setNetworkPolicy",
    args: { rules: [{ include: "defaults" }] },
    httpMethod: "POST",
    path: "/v1/sprites/demo%20sprite/policy/network",
    response: noContent(),
    verifies: true,
  },
  {
    name: "getPrivilegesPolicy",
    args: {},
    httpMethod: "GET",
    path: "/v1/sprites/demo%20sprite/policy/privileges",
    response: json({
      profile: "standard",
      devices: ["null"],
      noNewPrivileges: true,
    }),
    output: "getPrivilegesPolicy",
  },
  {
    name: "setPrivilegesPolicy",
    args: { noNewPrivileges: true },
    httpMethod: "POST",
    path: "/v1/sprites/demo%20sprite/policy/privileges",
    response: noContent(),
    verifies: true,
  },
  {
    name: "deletePrivilegesPolicy",
    args: {},
    httpMethod: "DELETE",
    path: "/v1/sprites/demo%20sprite/policy/privileges",
    response: noContent(),
    verifies: true,
  },
  {
    name: "getResourcesPolicy",
    args: {},
    httpMethod: "GET",
    path: "/v1/sprites/demo%20sprite/policy/resources",
    response: json({ memory: { limit_mb: 512, autoscale: true } }),
    output: "getResourcesPolicy",
  },
  {
    name: "setResourcesPolicy",
    args: { memory: { limit_mb: 1024 } },
    httpMethod: "POST",
    path: "/v1/sprites/demo%20sprite/policy/resources",
    response: noContent(),
    verifies: true,
  },
  {
    name: "deleteResourcesPolicy",
    args: {},
    httpMethod: "DELETE",
    path: "/v1/sprites/demo%20sprite/policy/resources",
    response: noContent(),
    verifies: true,
  },
];

registerRouteCases(routeCases);

Deno.test("network rule input rejects unknown keys instead of widening the rule", () => {
  const schemas = [
    (rule: JsonValue) =>
      runnable("setNetworkPolicy").arguments.safeParse({ rules: [rule] }),
    (rule: JsonValue) =>
      organization.methods.setNetworkPolicy.arguments.safeParse({
        select: { all: true },
        policy: { rules: [rule] },
      }),
  ];
  const rule = { domain: "api.example.com", action: "allow" };
  for (const parse of schemas) {
    assertEquals(parse(rule).success, true);
    for (
      const narrowing of [
        { methods: ["GET"] },
        { paths: ["/v1/*"] },
        { port: 443 },
      ]
    ) {
      assertEquals(parse({ ...rule, ...narrowing }).success, false);
    }
    assertEquals(parse({ ...rule, include: "defaults" }).success, false);
  }
});

Deno.test("privilege and resource policy input rejects unknown keys instead of dropping them", () => {
  const cases = [
    ["setPrivilegesPolicy", { profile: "minimal" }, { capabilities: [] }],
    ["setResourcesPolicy", { memory: { limit_mb: 512 } }, { cpus: 2 }],
    ["setResourcesPolicy", {}, { memory: { limit_mb: 512, swap_mb: 64 } }],
    ["setNetworkPolicy", { rules: [] }, { mode: "strict" }],
  ] as const;
  for (const [name, valid, unknown] of cases) {
    const onSprite = runnable(name).arguments;
    const onOrganization = organization.methods[name].arguments;
    const select = { all: true };
    for (
      const [policy, accepted] of [
        [valid, true],
        [{ ...valid, ...unknown }, false],
      ] as const
    ) {
      assertEquals(
        onSprite.safeParse({ ...globalArgs, ...policy }).success,
        accepted,
        name,
      );
      assertEquals(
        onOrganization.safeParse({ select, policy }).success,
        accepted,
        name,
      );
    }
  }
});

Deno.test("policy reads keep fields and values this extension does not know", async () => {
  const policies = {
    getNetworkPolicy: {
      rules: [{
        domain: "api.example.com",
        action: "audit",
        methods: ["GET"],
        port: 443,
      }],
      mode: "strict",
    },
    getPrivilegesPolicy: { profile: "custom", capabilities: ["NET_RAW"] },
    getResourcesPolicy: { memory: { limit_mb: 512, swap_mb: 64 }, cpus: 2 },
  } as const;
  for (
    const name of [
      "getNetworkPolicy",
      "getPrivilegesPolicy",
      "getResourcesPolicy",
    ] as const
  ) {
    const context = testContext(globalArgs);
    await withMockedFetch(
      [json(policies[name])],
      () => runnable(name).execute({}, context),
    );
    assertEquals(context.getWrittenResources()[0].data, policies[name], name);
  }
});
