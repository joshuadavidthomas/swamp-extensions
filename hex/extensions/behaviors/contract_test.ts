// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.6.7";
import { HexError } from "./_lib/errors.ts";
import { behavior } from "./hex.ts";

const { methods, resources, globalArguments } = behavior;

/** Methods whose handler would reject arguments its own schema produces. */
type Mismatched<M> = {
  [K in keyof M]: M[K] extends {
    arguments: infer S extends z.ZodType;
    // deno-lint-ignore no-explicit-any
    execute: (args: infer A, ctx: any) => unknown;
  } ? z.output<S> extends A ? never : K
    : K;
}[keyof M];
// Fails to compile, naming the methods, when any mismatch.
const _handlersMatch: [Mismatched<typeof behavior.methods>] extends [never]
  ? true
  : Mismatched<typeof behavior.methods> = true;

interface AnyMethod {
  arguments: z.ZodObject;
  // deno-lint-ignore no-explicit-any
  execute: (args: any, ctx: any) => Promise<unknown>;
}
const allMethods = Object.entries<AnyMethod>(methods).map(([name, method]) => ({
  name,
  ...method,
}));

const GLOBAL_VALUES = {
  binary: "/Applications/Hex.app/Contents/MacOS/hex",
  meetingsDir: "/hex-meetings",
  timeoutMs: 300_000,
};

/** The smallest valid arguments of each method that requires some. */
const MINIMAL = new Map<string, object>(Object.entries({
  "show": { meetingId: "m-1" },
  "search": { query: "term" },
}));

Deno.test("global arguments have the documented defaults", () => {
  const parsed = globalArguments.parse({});
  assertEquals(parsed.binary, "/Applications/Hex.app/Contents/MacOS/hex");
  assertEquals(parsed.timeoutMs, 300_000);
  assertEquals(parsed.meetingsDir, undefined);
});

Deno.test("no method argument shares a name with a global argument", () => {
  const globalNames = Object.keys(globalArguments.shape);
  const shared = allMethods.flatMap(({ name, arguments: schema }) =>
    Object.keys(schema.shape).filter((argument) =>
      globalNames.includes(argument)
    ).map((argument) => `${name} ${argument}`)
  );
  assertEquals(shared, []);
});

Deno.test("every method works with Swamp's merged global arguments and rejects unknown ones", async (t) => {
  for (const method of allMethods) {
    await t.step(method.name, async () => {
      const { arguments: schema, execute } = method;
      const declared = Object.keys(schema.shape);
      const merged = { ...GLOBAL_VALUES, ...MINIMAL.get(method.name) };

      const accepted = schema.safeParse(merged);
      assertEquals(accepted.error?.issues, undefined);
      const received = Object.keys(accepted.data ?? {});
      assertEquals(
        received.filter((name) => !declared.includes(name)),
        [],
      );

      const { error } = schema.safeParse({ ...merged, misspelled: "value" });
      assertEquals(
        error?.issues.map((issue) =>
          issue.code === "unrecognized_keys" ? issue.keys : issue.code
        ),
        [["misspelled"]],
      );

      const replaced = schema.parse({ ...merged, binary: "other-hex" });
      const refused = await assertRejects(
        () => execute(replaced, { globalArgs: GLOBAL_VALUES }),
        HexError,
        'Unrecognized arguments: "binary"',
      );
      assertEquals(refused.message.includes("other-hex"), false);

      const described = z.toJSONSchema(schema, { io: "input" });
      assertEquals(described.additionalProperties, false);
      assertEquals(Object.keys(described.properties ?? {}), declared);
    });
  }
});

Deno.test("methods are the read-only set and declare their kinds", () => {
  assertEquals(Object.keys(methods).sort(), [
    "list",
    "screenshot",
    "search",
    "settings",
    "show",
    "status",
  ]);
  assertEquals(
    Object.fromEntries(
      Object.entries<{ kind?: string }>(methods)
        .map(([name, { kind }]) => [name, kind]),
    ),
    {
      list: "list",
      show: "read",
      search: "list",
      settings: "read",
      status: "read",
      screenshot: "action",
    },
  );
});

Deno.test("records declare the fields other code reads", () => {
  assertEquals(Object.keys(resources).sort(), [
    "live",
    "meetings",
    "screenshot",
    "search",
    "settings",
    "show",
    "status",
  ]);
  for (const [name, { schema }] of Object.entries(resources)) {
    assertEquals("updatedAt" in schema.shape, true, name);
  }
  const show = resources.show.schema.shape;
  assertEquals("meeting" in show, true);
  assertEquals("entries" in show, true);
  assertEquals("chapters" in show, true);
  assertEquals("notes" in show, true);
  assertEquals("recordingDir" in show, true);
  assertEquals("manifest" in show, true);
  const audio = show.manifest.shape.audio.shape;
  assertEquals("path" in audio.system.unwrap().shape, true);
  assertEquals("first_arrival_us" in audio.system.unwrap().shape, true);
  assertEquals("samples" in audio.system.unwrap().shape, true);
  assertEquals("dropped_packets" in audio.system.unwrap().shape, true);
  assertEquals("calendar" in show.manifest.shape, true);
  const live = resources.live.schema.shape;
  assertEquals(
    [live.id.safeParse(null).success, live.title.safeParse(null).success],
    [true, true],
  );
});

Deno.test("versions and entry points match the manifest", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assertEquals(behavior.type, "@josh/hex/hex");
  assertEquals(manifest.includes(`version: "${behavior.version}"`), true);
  assertEquals(
    manifest.includes("extensions/behaviors/hex.ts"),
    true,
  );
});
