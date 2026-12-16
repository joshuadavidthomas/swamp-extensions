// SPDX-License-Identifier: MIT
/**
 * Prints the schemas of T3 Code's server API, read from its published source.
 *
 * `observe.ts` runs this in a process of its own with no permissions, because
 * it executes T3 Code's code. The import map it passes resolves the names below
 * to the source and dependency of one release.
 * @module
 */
// deno-lint-ignore-file no-explicit-any

/** What to print: RPCs by tag, and HTTP routes as `METHOD /path`. */
export type Wanted = { rpc: string[]; http: string[] };

// Not literals, so type checking does not look for another project's source.
const load = (name: string): Promise<any> => import(name);
const contracts = await load("t3code-contracts");
const Schema = await load("effect/Schema");
const RpcSchema = await load("effect/rpc/RpcSchema");

/** JSON Schema of a value as it travels, with its definitions inside it. */
function describe(schema: any) {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(
    Schema.toCodecJson(schema),
  );
  return Object.keys(definitions ?? {}).length
    ? { ...root, $defs: definitions }
    : root;
}

const { rpc, http }: Wanted = JSON.parse(Deno.args[0]);
const found = new Map<string, object>();
for (const tag of rpc) {
  const definition = contracts.WsRpcGroup.requests.get(tag);
  if (!definition) continue;
  const stream = RpcSchema.isStreamSchema(definition.successSchema);
  found.set(tag, {
    payload: describe(definition.payloadSchema),
    success: describe(
      stream ? definition.successSchema.success : definition.successSchema,
    ),
    stream,
  });
}
const endpoints: any[] = Object.values(contracts.EnvironmentHttpApi.groups)
  .flatMap((group: any) => Object.values(group.endpoints));
for (const route of http) {
  const endpoint = endpoints.find(({ method, path }) =>
    `${method} ${path}` === route
  );
  if (!endpoint) continue;
  const success = [...endpoint.success].map(describe);
  found.set(route, {
    success: success.length === 1 ? success[0] : { anyOf: success },
  });
}
console.log(JSON.stringify(Object.fromEntries(found)));
