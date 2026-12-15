// SPDX-License-Identifier: MIT
/**
 * Reads and changes a T3 Code environment: preferences, linked environments,
 * the MCP servers its agents get, and the theme.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type BehaviorContext,
  callAndStore,
  type DataHandle,
  type MethodResult,
  now,
} from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { originOf, sourceOf, sourcesOf } from "./_lib/redact.ts";
import { slugify } from "./_lib/prompts.ts";
import { JsonObject } from "./_lib/schemas.ts";

type Args = Record<string, unknown>;

const Preferences = z.object({
  defaultThreadEnvMode: z.string().nullish(),
  newWorktreesStartFromOrigin: z.boolean(),
  enableProviderUpdateChecks: z.boolean(),
  backgroundActivity: z.object({ profile: z.string() }),
  sourceControlWritingStyle: z.object({
    mode: z.string(),
    followChangeRequestTemplates: z.boolean(),
    customInstructions: z.string(),
    truncated: z.boolean(),
  }),
});
const Environment = z.object({
  environmentId: z.string(),
  label: z.string(),
  serverVersion: z.string(),
  platform: z.object({ os: z.string(), arch: z.string() }),
  preferences: Preferences,
  machine: z.object({
    pressure: z.record(z.string(), z.string()),
    cpuCount: z.number(),
    cpuUsedPercent: z.number().nullable(),
    memoryAvailableGb: z.number(),
    memoryTotalGb: z.number(),
    diskFreeGb: z.number().nullable(),
  }).optional(),
});
const LinksResult = z.object({
  // The local command lists links without naming this environment.
  environmentId: z.string().nullable().default(null),
  links: z.array(z.object({
    environmentId: z.string(),
    label: z.string(),
    status: z.string(),
    access: z.string(),
    expiresAt: z.string(),
    lastError: z.string().nullable(),
  })),
});
const UnlinkResult = z.object({
  environmentId: z.string(),
  removed: z.boolean(),
  endedThere: z.boolean(),
});
const McpValue = z.union([z.string(), z.object({ stored: z.boolean() })]);
const McpServer = z.object({
  enabled: z.boolean().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), McpValue).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), McpValue).optional(),
  oauth: z.object({
    clientId: z.string(),
    clientSecret: McpValue.optional(),
  }).optional(),
});
const McpServersResult = z.object({
  servers: z.record(z.string(), McpServer),
});
const ThemeResult = z.object({
  current: z.string(),
  sidebarRowLayout: z.record(z.string(), z.array(z.string())),
  builtIn: z.array(z.string()),
  published: z.array(z.object({
    id: z.string(),
    name: z.string(),
    hasCss: z.boolean(),
    hasBackground: z.boolean(),
  })),
  theme: JsonObject.optional(),
  themesDir: z.string(),
  guide: z.string(),
});
const ThemeChange = z.object({
  themeId: z.string().nullable().default(null),
  appearance: z.string().nullable().default(null),
  published: z.boolean(),
});

/** Store a result under one fixed name, stamped with when it was read. */
function storeAs(spec: string) {
  return (ctx: BehaviorContext, result: Args): Promise<DataHandle> =>
    ctx.writeResource(spec, spec, { ...result, observedAt: now() });
}

function storeUnlink(
  ctx: BehaviorContext,
  result: z.output<typeof UnlinkResult>,
): Promise<DataHandle> {
  const name = `unlink-${slugify(result.environmentId, 128)}`;
  return ctx.writeResource("unlink", name, { ...result, observedAt: now() });
}

/**
 * Describe a server without its values. T3 Code returns any value saved as
 * plain text, and a command's arguments or a URL's path can hold a key too.
 */
function describeServer(server: z.output<typeof McpServer>): Args {
  const { enabled = true, command, args = [], env, url, headers } = server;
  const secret = server.oauth?.clientSecret;
  return {
    enabled,
    command: command ?? null,
    argumentCount: args.length,
    env: sourcesOf(env),
    origin: url ? originOf(url) : null,
    headers: sourcesOf(headers),
    oauthClientId: server.oauth?.clientId ?? null,
    oauthClientSecret: secret === undefined ? null : sourceOf(secret),
  };
}

function storeMcpServers(
  ctx: BehaviorContext,
  { servers }: z.output<typeof McpServersResult>,
  { projectId }: Args,
): Promise<DataHandle> {
  const suffix = projectId ? `-${slugify(String(projectId), 128)}` : "";
  return ctx.writeResource("mcpServers", `mcp-servers${suffix}`, {
    projectId: projectId ?? null,
    servers: Object.fromEntries(
      Object.entries(servers)
        .map(([name, server]) => [name, describeServer(server)]),
    ),
    observedAt: now(),
  });
}

const savePreferences = callAndStore(
  "t3_environment_preferences_update",
  Preferences,
  storeAs("preferences"),
);

async function updatePreferences(
  args: Args,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  if (Object.values(args).every((value) => value === undefined)) {
    throw new T3CodeError("Set at least one preference to change.");
  }
  return await savePreferences(args, ctx);
}

const saveTheme = callAndStore(
  "t3_theme_set",
  ThemeChange,
  storeAs("themeChange"),
);

async function setTheme(
  args: Args,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const { themeId, theme, appearance, sidebarRowLayout } = args;
  if (theme && !themeId) {
    throw new T3CodeError("Set themeId to publish a theme.");
  }
  if (!themeId && !appearance && !sidebarRowLayout) {
    throw new T3CodeError("Set themeId, appearance, or sidebarRowLayout.");
  }
  return await saveTheme(args, ctx);
}

/** Reads and changes one T3 Code environment. */
export const behavior = {
  type: "@josh/t3code/environment",
  version: "2026.12.15.1",
  reports: ["@josh/t3code-summary"],
  globalArguments: z.object({
    transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
      "auto uses MCP when url is set and the local t3 command otherwise.",
    ),
    url: z.url({ protocol: /^https?$/ }).optional().describe(
      "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .optional().describe("MCP bearer token; use a vault reference."),
    environmentId: z.string().min(1).optional().describe(
      "Linked environment to act in. MCP only.",
    ),
    modeLimit: z.string().regex(
      /^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/,
    ).optional().describe(
      "Narrow this client's permissions, such as auto/default. MCP only.",
    ),
    t3Bin: z.string().min(1).optional().describe("Path to the t3 command."),
    baseDir: z.string().min(1).optional().describe(
      "T3 Code data directory for the local t3 command.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request or command, not for a whole wait."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216),
  }),
  resources: {
    environment: {
      description: "The server's identity, preferences, and current load",
      schema: z.object({
        environmentId: z.string(),
        label: z.string(),
        serverVersion: z.string(),
        platform: z.object({ os: z.string(), arch: z.string() }),
        preferences: z.object({
          defaultThreadEnvMode: z.string().nullish(),
          newWorktreesStartFromOrigin: z.boolean(),
          enableProviderUpdateChecks: z.boolean(),
          backgroundActivity: z.object({ profile: z.string() }),
          sourceControlWritingStyle: z.object({
            mode: z.string(),
            followChangeRequestTemplates: z.boolean(),
            customInstructions: z.string(),
            truncated: z.boolean(),
          }),
        }),
        machine: z.object({
          pressure: z.record(z.string(), z.string()),
          cpuCount: z.number(),
          cpuUsedPercent: z.number().nullable(),
          memoryAvailableGb: z.number(),
          memoryTotalGb: z.number(),
          diskFreeGb: z.number().nullable(),
        }).optional(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    links: {
      description: "Linked environments and whether each answers",
      schema: z.object({
        environmentId: z.string().nullable(),
        links: z.array(z.object({
          environmentId: z.string(),
          label: z.string(),
          status: z.string(),
          access: z.string(),
          expiresAt: z.string(),
          lastError: z.string().nullable(),
        })),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    unlink: {
      description: "The result of forgetting one linked environment",
      schema: z.object({
        environmentId: z.string(),
        removed: z.boolean(),
        endedThere: z.boolean(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    preferences: {
      description: "Preferences after the latest change",
      schema: z.object({
        defaultThreadEnvMode: z.string().nullish(),
        newWorktreesStartFromOrigin: z.boolean(),
        enableProviderUpdateChecks: z.boolean(),
        backgroundActivity: z.object({ profile: z.string() }),
        sourceControlWritingStyle: z.object({
          mode: z.string(),
          followChangeRequestTemplates: z.boolean(),
          customInstructions: z.string(),
          truncated: z.boolean(),
        }),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    mcpServers: {
      description:
        "MCP servers agents get, with the source of each value but not the value",
      schema: z.object({
        projectId: z.string().nullable(),
        servers: z.record(
          z.string(),
          z.object({
            enabled: z.boolean(),
            command: z.string().nullable(),
            argumentCount: z.number(),
            env: z.record(
              z.string(),
              z.enum(["stored", "missing", "variable", "literal"]),
            ),
            origin: z.string().nullable(),
            headers: z.record(
              z.string(),
              z.enum(["stored", "missing", "variable", "literal"]),
            ),
            oauthClientId: z.string().nullable(),
            oauthClientSecret: z.enum([
              "stored",
              "missing",
              "variable",
              "literal",
            ]).nullable(),
          }),
        ),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    theme: {
      description: "The current theme, published themes, and the theme guide",
      schema: z.object({
        current: z.string(),
        sidebarRowLayout: z.record(z.string(), z.array(z.string())),
        builtIn: z.array(z.string()),
        published: z.array(z.object({
          id: z.string(),
          name: z.string(),
          hasCss: z.boolean(),
          hasBackground: z.boolean(),
        })),
        theme: z.record(z.string(), z.unknown()).optional(),
        themesDir: z.string(),
        guide: z.string(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    themeChange: {
      description: "The latest theme change made here",
      schema: z.object({
        themeId: z.string().nullable(),
        appearance: z.string().nullable(),
        published: z.boolean(),
        observedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    read: {
      description: "Record the server's identity, preferences, and load",
      arguments: z.object({}),
      execute: callAndStore(
        "t3_environment_read",
        Environment,
        storeAs("environment"),
      ),
    },
    listLinks: {
      description: "List linked environments",
      arguments: z.object({}),
      execute: callAndStore(
        "t3_environment_links",
        LinksResult,
        storeAs("links"),
      ),
    },
    unlink: {
      description: "Forget a linked environment",
      arguments: z.object({
        environmentId: z.string().min(1).describe(
          "The environment to forget, from listLinks.",
        ),
      }),
      execute: callAndStore("t3_environment_unlink", UnlinkResult, storeUnlink),
    },
    updatePreferences: {
      description: "Change preferences; omitted ones stay as they are",
      arguments: z.object({
        defaultThreadEnvMode: z.enum(["local", "worktree"]).nullable()
          .optional(),
        newWorktreesStartFromOrigin: z.boolean().optional(),
        enableProviderUpdateChecks: z.boolean().optional(),
        backgroundActivity: z.object({
          profile: z.enum(["balanced", "performance", "battery-saver"]),
        }).optional(),
        sourceControlWritingStyle: z.object({
          mode: z.enum(["repo_conventions", "conventional_commits", "custom"])
            .optional(),
          customInstructions: z.string().optional(),
          followChangeRequestTemplates: z.boolean().optional(),
        }).optional(),
      }),
      execute: updatePreferences,
    },
    listMcpServers: {
      description: "List the MCP servers agents get, without secret values",
      arguments: z.object({
        projectId: z.string().min(1).optional().describe(
          "List this project's own entries instead.",
        ),
      }),
      execute: callAndStore(
        "t3_mcp_servers_read",
        McpServersResult,
        storeMcpServers,
      ),
    },
    updateMcpServer: {
      description: "Add, replace, or remove an MCP server agents get",
      arguments: z.object({
        name: z.string().regex(/^[a-z][a-z0-9_-]*$/).max(48),
        projectId: z.string().min(1).optional().describe(
          "Change only this project's entry.",
        ),
        server: z.object({
          enabled: z.boolean().optional(),
          command: z.string().trim().min(1).optional(),
          args: z.array(z.string()).meta({ sensitive: true }).optional(),
          env: z.record(
            z.string().trim().min(1),
            z.union([z.string(), z.object({ stored: z.literal(true) })]),
          ).meta({ sensitive: true }).optional().describe(
            "T3 Code saves text as written. Use ${VARIABLE} for a secret, or {stored: true} to keep one.",
          ),
          url: z.string().trim().min(1).meta({ sensitive: true }).optional(),
          headers: z.record(
            z.string().trim().min(1),
            z.union([z.string(), z.object({ stored: z.literal(true) })]),
          ).meta({ sensitive: true }).optional().describe(
            "T3 Code saves text as written. Use ${VARIABLE} for a secret, or {stored: true} to keep one.",
          ),
          oauth: z.object({
            clientId: z.string().trim().min(1),
            clientSecret: z.union([
              z.string(),
              z.object({ stored: z.literal(true) }),
            ]).meta({ sensitive: true }).optional(),
          }).optional(),
        }).nullable().describe("The whole server, or null to remove it."),
      }),
      execute: callAndStore(
        "t3_mcp_server_update",
        McpServersResult,
        storeMcpServers,
      ),
    },
    readTheme: {
      description: "Record the theme, published themes, and the theme guide",
      arguments: z.object({
        themeId: z.string()
          .regex(/^(?!(?:system|light|dark)$)[a-z0-9][a-z0-9-]{0,47}$/)
          .optional().describe("Also record this published theme's file."),
      }),
      execute: callAndStore("t3_theme_read", ThemeResult, storeAs("theme")),
    },
    setTheme: {
      description: "Publish or choose a theme, mode, or sidebar layout",
      arguments: z.object({
        themeId: z.string()
          .regex(/^(?!(?:system|light|dark)$)[a-z0-9][a-z0-9-]{0,47}$/)
          .optional(),
        theme: z.object({
          version: z.literal(1).optional(),
          name: z.string().trim().min(1).max(48),
          appearance: z.enum(["light", "dark"]),
          canvas: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
            .optional(),
          accent: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)
            .optional(),
          colors: z.record(z.string(), z.string().trim().min(1).max(64))
            .optional(),
          variants: z.object({
            light: z.record(z.string(), z.string().trim().min(1).max(64))
              .optional(),
            dark: z.record(z.string(), z.string().trim().min(1).max(64))
              .optional(),
          }).optional(),
          css: z.string().max(100_000).optional(),
        }).optional().describe("Publish this theme as themeId."),
        appearance: z.enum(["light", "dark", "system"]).optional(),
        sidebarRowLayout: z.record(z.string(), z.array(z.string())).optional(),
      }),
      execute: setTheme,
    },
  },
};
