// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.6.7";
import { ScreenError } from "./_lib/errors.ts";
import { behavior } from "./screen_capture.ts";

const { methods, resources, globalArguments, checks } = behavior;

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
  dir: "~/.local/share/meeting-notes/frames",
  app: "Microsoft Teams",
  everySeconds: 5,
  changedShare: 0.2,
  settledShare: 0.05,
  minGapSeconds: 15,
  maxFrames: 120,
  format: "jpeg",
  maxWidth: 1600,
  keepAll: false,
};

/** The smallest valid arguments of each method that requires some. */
const MINIMAL = new Map<string, object>(Object.entries({
  "capture": { meetingId: "1766-4421", title: "Weekly sync" },
  "collect": { meetingId: "1766-4421", startedAtMs: 1_766_000_000_000 },
  "prune": {},
  "replay": {
    meetingId: "1766-4421",
    startedAtMs: 1_766_000_000_000,
    source: "screen-raw",
  },
}));

Deno.test("global arguments have the documented defaults", () => {
  assertEquals(globalArguments.parse({}), GLOBAL_VALUES);
});

Deno.test("global arguments refuse shares outside 0 to 1 and unknown formats", () => {
  assertEquals(globalArguments.safeParse({ changedShare: 1.5 }).success, false);
  assertEquals(
    globalArguments.safeParse({ settledShare: -0.1 }).success,
    false,
  );
  assertEquals(globalArguments.safeParse({ format: "gif" }).success, false);
  assertEquals(globalArguments.safeParse({ maxFrames: 1.5 }).success, false);
  assertEquals(
    globalArguments.safeParse({ keepAll: true, format: "png" }).success,
    true,
  );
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

      const replaced = schema.parse({ ...merged, dir: "/elsewhere" });
      const refused = await assertRejects(
        () => execute(replaced, { globalArgs: GLOBAL_VALUES }),
        ScreenError,
        'Unrecognized arguments: "dir"',
      );
      assertEquals(refused.message.includes("/elsewhere"), false);

      const described = z.toJSONSchema(schema, { io: "input" });
      assertEquals(described.additionalProperties, false);
      assertEquals(Object.keys(described.properties ?? {}), declared);
    });
  }
});

Deno.test("methods are the capture set and declare their kinds", () => {
  assertEquals(Object.keys(methods).sort(), [
    "capture",
    "collect",
    "prune",
    "replay",
  ]);
  assertEquals(
    Object.fromEntries(
      Object.entries<{ kind?: string }>(methods)
        .map(([name, { kind }]) => [name, kind]),
    ),
    { capture: "action", collect: "read", prune: "action", replay: "read" },
  );
});

Deno.test("capture has defaults for how long a burst lasts", () => {
  assertEquals(
    methods.capture.arguments.parse({
      ...GLOBAL_VALUES,
      meetingId: "1-1",
      title: "T",
    }).forSeconds,
    50,
  );
  assertEquals(methods.prune.arguments.parse(GLOBAL_VALUES).maxAgeDays, 30);
});

Deno.test("a meeting id cannot name a path", () => {
  const { safeParse } = methods.capture.arguments;
  for (const meetingId of ["../etc", "a/b", "", ".hidden", "a b"]) {
    assertEquals(
      safeParse({ ...GLOBAL_VALUES, meetingId, title: "T" }).success,
      false,
      meetingId,
    );
  }
});

Deno.test("the pre-flight check applies to capture only", () => {
  assertEquals(Object.keys(checks), ["screen-recording-allowed"]);
  assertEquals(checks["screen-recording-allowed"].appliesTo, ["capture"]);
});

Deno.test("records declare the fields other code reads", () => {
  assertEquals(Object.keys(resources).sort(), [
    "frames",
    "pruned",
    "replay",
    "tick",
  ]);
  for (const [name, { schema }] of Object.entries(resources)) {
    assertEquals("updatedAt" in schema.shape, true, name);
  }
  assertEquals(
    Object.keys(resources.tick.schema.shape).sort(),
    [
      "kept",
      "lastKept",
      "lastThumbnail",
      "meetingId",
      "pending",
      "samplesTaken",
      "status",
      "totalKeptSoFar",
      "updatedAt",
      "windowTitle",
    ],
  );
  assertEquals(
    Object.keys(resources.frames.schema.shape).includes("frames"),
    true,
  );
  assertEquals(
    Object.keys(resources.frames.schema.shape).includes("count"),
    true,
  );
  assertEquals(Object.keys(resources.pruned.schema.shape).sort(), [
    "removedDirs",
    "removedFiles",
    "updatedAt",
  ]);
});

Deno.test("versions and entry points match the manifest", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assertEquals(behavior.type, "@josh/screen-capture/screen");
  assertEquals(manifest.includes(`version: "${behavior.version}"`), true);
  assertEquals(
    manifest.includes("extensions/behaviors/screen_capture.ts"),
    true,
  );
});
