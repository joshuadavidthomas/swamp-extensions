// SPDX-License-Identifier: MIT
/** One organization connection to a provider, bound by its saved connection id. @module */
import { z } from "npm:zod@4.4.3";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  ApiError,
  type Context,
  type EmptyArgs,
  emptyRequest,
  jsonRequest,
  runMethod,
  segment,
} from "./_lib/core.ts";
import {
  AccessPolicySchema,
  ConnectionBalanceSchema,
  ConnectionResponseSchema,
  ConnectionSchema,
  ConnectionUsageSchema,
  CustomApiTestSchema,
} from "./_lib/connectors.ts";

const ConnectorArgsSchema = z.object({
  token: z.string().meta({ sensitive: true }).min(1).regex(
    /^[\x21-\x7e]+$/,
    "Use a bearer token without spaces or control characters.",
  ).describe("Organization token; use a vault reference."),
  baseUrl: z.url({ protocol: /^https$/, error: "Use an HTTPS API endpoint." })
    .optional().default("https://api.sprites.dev"),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).optional().default(
    300_000,
  ),
  maxResponseBytes: z.number().int().min(1).max(1_073_741_824).optional()
    .default(
      67_108_864,
    ),
  name: z.string().min(1).describe("Local instance name for this connection."),
  provider: z.string().min(1),
});
type ConnectorContext = Context<z.output<typeof ConnectorArgsSchema>>;
function methodDescription(name: string): string {
  const methods: Record<string, { description: string }> = model.methods;
  return methods[name].description;
}
const AuthorizationSchema = z.object({
  authorize_url: z.string().meta({ sensitive: true }),
  state: z.string().meta({ sensitive: true }),
  expires_at: z.iso.datetime({ offset: true }).optional(),
}).meta({ sensitive: true });
const CreateCustomApiArgs = z.object({
  connector_name: z.string().min(1).describe(
    "Connector name in the organization. An existing custom API connector with this name is overwritten.",
  ),
  base_api_url: z.string().min(1).describe("Base URL of the provider API."),
  access_token: z.string().min(1).meta({ sensitive: true }).describe(
    "Use a vault reference for the provider credential.",
  ),
  refresh_token: z.string().optional().meta({ sensitive: true }),
  description: z.string().optional(),
  auth_method: z.enum(["header", "url_path", "query_param", "custom_header"])
    .optional().describe("Where the credential is placed on requests."),
  auth_header_prefix: z.string().optional().describe(
    "Authorization value prefix when auth_method is header.",
  ),
  auth_url_path_template: z.string().optional().describe(
    "Path template when auth_method is url_path; {token} becomes the credential.",
  ),
  auth_query_param_name: z.string().optional().describe(
    "Query parameter name when auth_method is query_param.",
  ),
  auth_custom_header_name: z.string().optional().describe(
    "Header name when auth_method is custom_header.",
  ),
  test_url: z.string().optional().describe(
    "Absolute URL the test fetches, or a path relative to base_api_url when auth_method is url_path.",
  ),
  access_policy: z.strictObject(AccessPolicySchema.shape).describe(
    "Complete connector access policy. An empty policy denies every Sprite.",
  ).optional(),
});
const UpdateCustomApiArgs = z.object({
  connector_name: z.string().min(1).optional().describe(
    "New connector name in the organization.",
  ),
  base_api_url: z.string().min(1).optional().describe(
    "Moving this or test_url to a new origin also requires access_token.",
  ),
  access_token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Replacement credential; omit it to keep the stored one.",
  ),
  refresh_token: z.string().optional().meta({ sensitive: true }).describe(
    "Replacement refresh token; the API applies it only with access_token.",
  ),
  description: z.string().optional(),
  auth_method: z.enum(["header", "url_path", "query_param", "custom_header"])
    .optional().describe("Where the credential is placed on requests."),
  auth_header_prefix: z.string().optional().describe(
    "Authorization value prefix when auth_method is header.",
  ),
  auth_url_path_template: z.string().optional().describe(
    "Path template when auth_method is url_path; {token} becomes the credential.",
  ),
  auth_query_param_name: z.string().optional().describe(
    "Query parameter name when auth_method is query_param.",
  ),
  auth_custom_header_name: z.string().optional().describe(
    "Header name when auth_method is custom_header.",
  ),
  test_url: z.string().optional().describe(
    "Absolute URL the test fetches, or a path relative to base_api_url when auth_method is url_path.",
  ),
}).refine(
  (args) => Object.values(args).some((value) => value !== undefined),
  { message: "Provide at least one field to update." },
).refine(
  (args) => args.refresh_token === undefined || args.access_token !== undefined,
  { message: "refresh_token requires access_token." },
);
/**
 * The API field is `name`, which is already this model's global argument for the local
 * instance. A method argument with that name would silently take the instance's name.
 */
function customApiBody<T extends { connector_name?: string }>(
  { connector_name, ...fields }: T,
): Omit<T, "connector_name"> & { name?: string } {
  return { name: connector_name, ...fields };
}
const TestCustomApiArgs = z.object({
  base_api_url: z.string().min(1).optional(),
  access_token: z.string().min(1).optional().meta({ sensitive: true }).describe(
    "Credential to test; required when no connection is saved.",
  ),
  auth_method: z.enum(["header", "url_path", "query_param", "custom_header"])
    .optional().describe("Where the credential is placed on requests."),
  auth_header_prefix: z.string().optional().describe(
    "Authorization value prefix when auth_method is header.",
  ),
  auth_url_path_template: z.string().optional().describe(
    "Path template when auth_method is url_path; {token} becomes the credential.",
  ),
  auth_query_param_name: z.string().optional().describe(
    "Query parameter name when auth_method is query_param.",
  ),
  auth_custom_header_name: z.string().optional().describe(
    "Header name when auth_method is custom_header.",
  ),
  test_url: z.string().optional().describe(
    "Absolute URL the test fetches, or a path relative to base_api_url when auth_method is url_path.",
  ),
});

async function boundId(ctx: ConnectorContext): Promise<string | undefined> {
  const saved = z.object({ id: z.string().min(1) }).safeParse(
    await ctx.readResource("state"),
  );
  return saved.success ? saved.data.id : undefined;
}
async function unbound(ctx: ConnectorContext): Promise<void> {
  if (await boundId(ctx) !== undefined) {
    throw new Error(
      "A connection id is already saved. Use another instance to create a connection.",
    );
  }
}
async function savedId(ctx: ConnectorContext): Promise<string> {
  const id = await boundId(ctx);
  if (id === undefined) {
    throw new Error(
      "No connection identity is saved. Create or look it up first.",
    );
  }
  return id;
}
function path(id: string): string {
  return `/v1/oauth/connections/${segment(id)}`;
}
async function request(
  ctx: ConnectorContext,
  verb: string,
  route: string,
  options: Parameters<typeof jsonRequest>[4] = {},
) {
  return (await jsonRequest(
    ctx,
    verb,
    route,
    ConnectionResponseSchema,
    options,
  )).connection;
}

/** Bind once with a creation method, or adopt an existing connection with lookup. */
export const model = {
  type: "@josh/sprites/connector",
  version: "2026.12.15.1",
  upgrades: [
    {
      toVersion: "2026.12.15.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
  globalArguments: ConnectorArgsSchema,
  resources: {
    state: {
      schema: ConnectionSchema,
      description: "This organization connection and its current access policy",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    authorize: {
      schema: AuthorizationSchema,
      description: "Sensitive provider authorization URL and OAuth state",
      lifetime: "1d",
      garbageCollection: 10,
    },
    testCustomApi: {
      schema: CustomApiTestSchema,
      description: "Outcome of the last custom API credential test",
      lifetime: "7d",
      garbageCollection: 10,
    },
    getBalance: {
      schema: ConnectionBalanceSchema,
      description: "Provider balance of this managed connection",
      lifetime: "infinite",
      garbageCollection: 10,
    },
    getUsage: {
      schema: ConnectionUsageSchema,
      description:
        "Gateway spend for the current UTC day, week, and month to date",
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    createApiKey: {
      description:
        "Create an API-key connection; refuse an already bound instance",
      arguments: z.object({
        api_key: z.string().min(1).meta({ sensitive: true }).describe(
          "Use a vault reference for the provider credential.",
        ),
        access_policy: z.strictObject(AccessPolicySchema.shape).describe(
          "Complete connector access policy. An empty policy denies every Sprite.",
        ).optional(),
        base_api_url: z.string().min(1).optional().describe(
          "Database REST URL; required for Upstash Redis.",
        ),
        region: z.string().min(1).optional().describe(
          "AWS region for Amazon Bedrock.",
        ),
      }),
      execute: (
        args: {
          api_key: string;
          base_api_url?: string;
          region?: string;
          access_policy?: z.output<typeof AccessPolicySchema>;
        },
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("createApiKey"),
          "state",
          ConnectionSchema,
          async () => {
            await unbound(ctx);
            return request(ctx, "POST", "/v1/oauth/connections/api_key", {
              json: { provider: ctx.globalArgs.provider, ...args },
            });
          },
        ),
    },
    createCustomApi: {
      description:
        "Create a custom API connection, or overwrite the one with the same name; refuse an already bound instance",
      arguments: CreateCustomApiArgs,
      execute: (
        args: z.output<typeof CreateCustomApiArgs>,
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("createCustomApi"),
          "state",
          ConnectionSchema,
          async () => {
            await unbound(ctx);
            if (ctx.globalArgs.provider !== "custom_api") {
              throw new Error(
                "createCustomApi requires an instance whose provider is custom_api.",
              );
            }
            return request(ctx, "POST", "/v1/oauth/connections/custom_api", {
              json: customApiBody(args),
            });
          },
        ),
    },
    updateCustomApi: {
      description:
        "Update this custom API connection; omitted fields keep their stored values",
      arguments: UpdateCustomApiArgs,
      execute: (
        args: z.output<typeof UpdateCustomApiArgs>,
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("updateCustomApi"),
          "state",
          ConnectionSchema,
          async () =>
            request(
              ctx,
              "PUT",
              `/v1/oauth/connections/custom_api/${segment(await savedId(ctx))}`,
              { json: customApiBody(args) },
            ),
        ),
    },
    testCustomApi: {
      description:
        "Send one test request to a custom API, using the saved connection for omitted fields; a rejected credential is saved as status error, not a method failure",
      arguments: TestCustomApiArgs,
      execute: (
        args: z.output<typeof TestCustomApiArgs>,
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("testCustomApi"),
          "testCustomApi",
          CustomApiTestSchema,
          async () => {
            const connection_id = await boundId(ctx);
            if (
              connection_id === undefined &&
              (args.access_token === undefined || args.test_url === undefined)
            ) {
              throw new Error(
                "Provide access_token and test_url when no connection is saved.",
              );
            }
            return (await jsonRequest(
              ctx,
              "POST",
              "/v1/oauth/connections/custom_api/test",
              z.object({ result: CustomApiTestSchema }),
              { json: { ...args, connection_id } },
            )).result;
          },
        ),
    },
    provision: {
      description:
        "Provision a managed connection; refuse an already bound instance",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ConnectorContext) =>
        runMethod(
          ctx,
          methodDescription("provision"),
          "state",
          ConnectionSchema,
          async () => {
            await unbound(ctx);
            return request(ctx, "POST", "/v1/oauth/connections/provision", {
              json: { provider: ctx.globalArgs.provider },
            });
          },
        ),
    },
    authorize: {
      description:
        "Start provider OAuth authorization; refuse an already bound instance",
      arguments: z.object({
        scopes: z.string().optional().describe(
          "Comma-separated scopes API field that replaces the provider defaults.",
        ),
        add_scopes: z.string().optional().describe(
          "Comma-separated add_scopes API field added to an existing grant.",
        ),
        redirect_uri: z.string().optional(),
        state: z.string().optional().meta({ sensitive: true }).describe(
          "Optional OAuth state API field. Sprites generates one when omitted.",
        ),
        site_url: z.string().optional().describe(
          "Base URL of a self-hosted provider, such as a Discourse forum.",
        ),
        application_name: z.string().optional().describe(
          "Application name shown during consent, for providers that ask for one.",
        ),
        auth_redirect: z.string().optional().describe(
          "Where the provider sends the browser after consent, if it supports that.",
        ),
        user_id: z.string().optional().describe(
          "User to associate with the connection.",
        ),
      }),
      execute: (
        args: {
          scopes?: string;
          add_scopes?: string;
          redirect_uri?: string;
          state?: string;
          site_url?: string;
          application_name?: string;
          auth_redirect?: string;
          user_id?: string;
        },
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("authorize"),
          "authorize",
          AuthorizationSchema,
          async () => {
            await unbound(ctx);
            return jsonRequest(
              ctx,
              "GET",
              `/v1/oauth/${segment(ctx.globalArgs.provider)}/authorize`,
              AuthorizationSchema,
              { query: args },
            );
          },
        ),
    },
    callback: {
      description:
        "Complete the saved pending OAuth authorization without automatic retries",
      arguments: z.object({
        code: z.string().min(1).optional().meta({ sensitive: true }),
        redirect_uri: z.string().optional(),
        access_policy: z.strictObject(AccessPolicySchema.shape).describe(
          "Complete connector access policy. An empty policy denies every Sprite.",
        ).optional(),
        credential: z.string().min(1).optional().meta({ sensitive: true })
          .describe("For providers whose flow does not return a code."),
        payload: z.string().min(1).optional().meta({ sensitive: true })
          .describe("For providers that return a payload instead of a code."),
        user_id: z.string().optional().describe(
          "User to associate with the connection, when the provider names none.",
        ),
      }).refine(
        (args) =>
          args.code !== undefined || args.credential !== undefined ||
          args.payload !== undefined,
        { message: "Provide code, credential, or payload." },
      ),
      execute: (
        args: {
          code?: string;
          credential?: string;
          payload?: string;
          user_id?: string;
          redirect_uri?: string;
          access_policy?: z.output<typeof AccessPolicySchema>;
        },
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("callback"),
          "state",
          ConnectionSchema,
          async () => {
            await unbound(ctx);
            const pending = AuthorizationSchema.safeParse(
              await ctx.readResource("authorize"),
            );
            if (!pending.success) {
              throw new Error(
                "No pending OAuth authorization is saved. Run authorize first.",
              );
            }
            const connection = await request(
              ctx,
              "POST",
              `/v1/oauth/${segment(ctx.globalArgs.provider)}/callback`,
              { json: { ...args, state: pending.data.state } },
            );
            await ctx.deleteResource("authorize");
            return connection;
          },
        ),
    },
    get: {
      description: "Read this saved organization connection",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ConnectorContext) =>
        runMethod(
          ctx,
          methodDescription("get"),
          "state",
          ConnectionSchema,
          async () => request(ctx, "GET", path(await savedId(ctx))),
        ),
    },
    getBalance: {
      description:
        "Read the provider balance of this connection; only provisioned connections have one",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ConnectorContext) =>
        runMethod(
          ctx,
          methodDescription("getBalance"),
          "getBalance",
          ConnectionBalanceSchema,
          async () =>
            (await jsonRequest(
              ctx,
              "GET",
              `${path(await savedId(ctx))}/balance`,
              z.object({ balance: ConnectionBalanceSchema }),
            )).balance,
        ),
    },
    getUsage: {
      description:
        "Read this connection's gateway spend; only provisioned and platform connections report it",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ConnectorContext) =>
        runMethod(
          ctx,
          methodDescription("getUsage"),
          "getUsage",
          ConnectionUsageSchema,
          async () =>
            (await jsonRequest(
              ctx,
              "GET",
              `${path(await savedId(ctx))}/usage`,
              z.object({ usage: ConnectionUsageSchema }),
            )).usage,
        ),
    },
    updatePolicy: {
      description: "Replace this connection's complete access policy",
      arguments: z.object({
        access_policy: z.strictObject(AccessPolicySchema.shape).describe(
          "Complete connector access policy. An empty policy denies every Sprite.",
        ),
      }),
      execute: (
        args: { access_policy: z.output<typeof AccessPolicySchema> },
        ctx: ConnectorContext,
      ) =>
        runMethod(
          ctx,
          methodDescription("updatePolicy"),
          "state",
          ConnectionSchema,
          async () =>
            request(ctx, "PUT", path(await savedId(ctx)), { json: args }),
        ),
    },
    delete: {
      description:
        "Delete this connection; an already absent connection succeeds",
      arguments: z.object({}),
      execute: (_args: EmptyArgs, ctx: ConnectorContext) =>
        runMethod(ctx, methodDescription("delete"), null, async () => {
          const id = await savedId(ctx);
          try {
            await emptyRequest(ctx, "DELETE", path(id));
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) {
              throw error;
            }
          }
          await ctx.deleteResource("state");
        }),
    },
    lookup: {
      description: "Adopt an existing organization connection id",
      arguments: z.object({ id: z.string().min(1) }),
      execute: (args: { id: string }, ctx: ConnectorContext) =>
        runMethod(
          ctx,
          methodDescription("lookup"),
          "state",
          ConnectionSchema,
          () => request(ctx, "GET", path(args.id)),
        ),
    },
  },
};
rejectUnknownArguments(model);
