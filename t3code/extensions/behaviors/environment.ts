// SPDX-License-Identifier: MIT
/**
 * Reads and changes a T3 Code environment: preferences, linked environments,
 * the MCP servers its agents get, and the theme.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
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
import { JsonObject, type JsonRecord } from "./_lib/schemas.ts";

const Preferences = z.object({
  defaultThreadEnvMode: z.string().nullish(),
  newWorktreesStartFromOrigin: z.boolean().optional(),
  enableProviderUpdateChecks: z.boolean().optional(),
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
const McpValueSource = z.enum(["stored", "missing", "variable", "literal"]);
/** What is stored about a server in place of its values. */
const McpServerSummary = z.object({
  enabled: z.boolean(),
  command: z.string().nullable(),
  argumentCount: z.number(),
  env: z.record(z.string(), McpValueSource),
  origin: z.string().nullable(),
  headers: z.record(z.string(), McpValueSource),
  oauthClientId: z.string().nullable(),
  oauthClientSecret: McpValueSource.nullable(),
});
const McpServersResult = z.object({
  servers: z.record(z.string(), McpServer),
});
const ThemeResult = z.object({
  current: z.string(),
  // Releases up to 0.1.16 do not return it.
  sidebarRowLayout: z.record(z.string(), z.array(z.string())).optional(),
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

/** A value to save for a server, or a request to keep the saved one. */
const McpValueInput = z.union([
  z.string(),
  z.strictObject({ stored: z.literal(true) }),
]);
const HexColor = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
const ThemeColors = z.record(z.string(), z.string().trim().min(1).max(64));

/** Store a result under one fixed name, stamped with when it was read. */
function storeAs(spec: string) {
  return (ctx: BehaviorContext, result: JsonRecord): Promise<DataHandle> =>
    ctx.writeResource(spec, spec, { ...result, updatedAt: now() });
}

function storeUnlink(
  ctx: BehaviorContext,
  result: z.output<typeof UnlinkResult>,
): Promise<DataHandle> {
  const name = `unlink-${slugify(result.environmentId, 128)}`;
  return ctx.writeResource("unlink", name, { ...result, updatedAt: now() });
}

const forgetEnvironment = callAndStore(
  "t3_environment_unlink",
  UnlinkResult,
  storeUnlink,
);

/**
 * Forget a linked environment. Swamp fills in an omitted argument from a global
 * argument of the same name, so this one is not called `environmentId`.
 */
function unlink(
  { linkedEnvironmentId }: { linkedEnvironmentId: string },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  return forgetEnvironment({ environmentId: linkedEnvironmentId }, ctx);
}

/**
 * Describe a server without its values. T3 Code returns any value saved as
 * plain text, and a command's arguments or a URL's path can hold a key too.
 */
function describeServer(
  server: z.output<typeof McpServer>,
): z.output<typeof McpServerSummary> {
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
  { projectId }: { projectId?: string },
): Promise<DataHandle> {
  const suffix = projectId ? `-${slugify(projectId, 128)}` : "";
  return ctx.writeResource("mcpServers", `mcp-servers${suffix}`, {
    projectId: projectId ?? null,
    servers: Object.fromEntries(
      Object.entries(servers)
        .map(([name, server]) => [name, describeServer(server)]),
    ),
    updatedAt: now(),
  });
}

interface PreferencesUpdateArgs {
  defaultThreadEnvMode?: "local" | "worktree" | null;
  newWorktreesStartFromOrigin?: boolean;
  enableProviderUpdateChecks?: boolean;
  backgroundActivity?: {
    profile: "balanced" | "performance" | "battery-saver";
  };
  sourceControlWritingStyle?: {
    mode?: "repo_conventions" | "conventional_commits" | "custom";
    customInstructions?: string;
    followChangeRequestTemplates?: boolean;
  };
}

const savePreferences = callAndStore(
  "t3_environment_preferences_update",
  Preferences,
  storeAs("preferences"),
);

async function updatePreferences(
  args: PreferencesUpdateArgs,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  if (Object.values(args).every((value) => value === undefined)) {
    throw new T3CodeError("Set at least one preference to change.");
  }
  return await savePreferences(args, ctx);
}

interface ThemeChoice {
  themeId?: string;
  theme?: object;
  appearance?: string;
  sidebarRowLayout?: object;
}

const saveTheme = callAndStore(
  "t3_theme_set",
  ThemeChange,
  storeAs("themeChange"),
);

async function setTheme(
  args: ThemeChoice,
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
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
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
      .default(16_777_216).describe("Largest response to accept, in bytes."),
  }),
  resources: {
    environment: {
      description: "The server's identity, preferences, and current load",
      schema: Environment.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    links: {
      description: "Linked environments and whether each answers",
      schema: LinksResult.extend({
        // The reply's defaults are filled in before it is stored.
        environmentId: z.string().nullable(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    unlink: {
      description: "The result of forgetting one linked environment",
      schema: UnlinkResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    preferences: {
      description: "Preferences after the latest change",
      schema: Preferences.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    mcpServers: {
      description:
        "MCP servers agents get, with the source of each value but not the value",
      schema: z.object({
        projectId: z.string().nullable(),
        servers: z.record(z.string(), McpServerSummary),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    theme: {
      description: "The current theme, published themes, and the theme guide",
      schema: ThemeResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    themeChange: {
      description: "The latest theme change made here",
      schema: ThemeChange.extend({
        // The reply's defaults are filled in before it is stored.
        themeId: z.string().nullable(),
        appearance: z.string().nullable(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    read: {
      description:
        "Record the server's identity, preferences, and current load. MCP only",
      kind: "read",
      arguments: z.object({}),
      execute: callAndStore(
        "t3_environment_read",
        Environment,
        storeAs("environment"),
      ),
    },
    listLinks: {
      description: "List linked environments",
      kind: "list",
      arguments: z.object({}),
      execute: callAndStore(
        "t3_environment_links",
        LinksResult,
        storeAs("links"),
      ),
    },
    unlink: {
      description: "Forget a linked environment",
      kind: "action",
      arguments: z.object({
        linkedEnvironmentId: z.string().min(1).describe(
          "The environment to forget, from listLinks.",
        ),
      }),
      execute: unlink,
    },
    updatePreferences: {
      description:
        "Change the server's preferences; omitted ones stay as they are. MCP only",
      kind: "update",
      arguments: z.object({
        defaultThreadEnvMode: z.enum(["local", "worktree"]).nullable()
          .optional().describe(
            "Where new threads work: local is the project folder, worktree a new checkout. null restores the default.",
          ),
        newWorktreesStartFromOrigin: z.boolean().optional().describe(
          "Start new worktrees from the remote branch, not the local one.",
        ),
        enableProviderUpdateChecks: z.boolean().optional().describe(
          "Check for new versions of the agents' tools.",
        ),
        backgroundActivity: z.strictObject({
          profile: z.enum(["balanced", "performance", "battery-saver"]),
        }).optional().describe("How much the server does in the background."),
        sourceControlWritingStyle: z.strictObject({
          mode: z.enum(["repo_conventions", "conventional_commits", "custom"])
            .optional(),
          customInstructions: z.string().optional(),
          followChangeRequestTemplates: z.boolean().optional(),
        }).optional().describe(
          "How agents write commits and pull requests. An empty customInstructions clears it.",
        ),
      }),
      execute: updatePreferences,
    },
    listMcpServers: {
      description:
        "List the MCP servers agents get, without secret values. MCP only",
      kind: "list",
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
      description: "Add, replace, or remove an MCP server agents get. MCP only",
      kind: "update",
      arguments: z.object({
        name: z.string().regex(/^[a-z][a-z0-9_-]*$/).max(48).describe(
          "Name of the server's entry.",
        ),
        projectId: z.string().min(1).optional().describe(
          "Change only this project's entry.",
        ),
        server: z.strictObject({
          enabled: z.boolean().optional(),
          command: z.string().trim().min(1).optional(),
          args: z.array(z.string()).meta({ sensitive: true }).optional(),
          env: z.record(
            z.string().trim().min(1),
            McpValueInput,
          ).meta({ sensitive: true }).optional().describe(
            "T3 Code saves text as written. Use ${VARIABLE} for a secret, or {stored: true} to keep one.",
          ),
          url: z.string().trim().min(1).meta({ sensitive: true }).optional(),
          headers: z.record(
            z.string().trim().min(1),
            McpValueInput,
          ).meta({ sensitive: true }).optional().describe(
            "T3 Code saves text as written. Use ${VARIABLE} for a secret, or {stored: true} to keep one.",
          ),
          oauth: z.strictObject({
            clientId: z.string().trim().min(1),
            clientSecret: McpValueInput.meta({ sensitive: true }).optional(),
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
      description:
        "Record the theme, published themes, and the theme guide. MCP only",
      kind: "read",
      arguments: z.object({
        themeId: z.string()
          .regex(/^(?!(?:system|light|dark)$)[a-z0-9][a-z0-9-]{0,47}$/)
          .optional().describe("Also record this published theme's file."),
      }),
      execute: callAndStore("t3_theme_read", ThemeResult, storeAs("theme")),
    },
    setTheme: {
      description:
        "Publish or choose a T3 Code theme, color mode, or sidebar layout. Run readTheme first",
      kind: "update",
      arguments: z.object({
        themeId: z.string()
          .regex(/^(?!(?:system|light|dark)$)[a-z0-9][a-z0-9-]{0,47}$/)
          .optional().describe(
            "Theme to switch to, or the id to publish theme under.",
          ),
        theme: z.strictObject({
          version: z.literal(1).optional(),
          name: z.string().trim().min(1).max(48),
          appearance: z.enum(["light", "dark"]),
          canvas: HexColor.optional(),
          accent: HexColor.optional(),
          colors: ThemeColors.optional(),
          variants: z.strictObject({
            light: ThemeColors.optional(),
            dark: ThemeColors.optional(),
          }).optional(),
          css: z.string().max(100_000).optional(),
        }).optional().describe("Publish this theme as themeId. MCP only."),
        appearance: z.enum(["light", "dark", "system"]).optional().describe(
          "Use light or dark colors, or follow the system. MCP only.",
        ),
        sidebarRowLayout: z.record(z.string(), z.array(z.string())).optional()
          .describe(
            "What thread rows show; readTheme records the guide. Needs T3 Code newer than 0.1.16. MCP only.",
          ),
      }),
      execute: setTheme,
    },
  },
};
rejectUnknownArguments(behavior);
