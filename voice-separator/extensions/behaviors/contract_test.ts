// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.6.7";
import { SeparatorError } from "./_lib/errors.ts";
import { ENGINE_NAMES } from "./_lib/schemas.ts";
import { behavior } from "./voice_separator.ts";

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
  engine: "speakrs",
  binary: "/engines/speakrs",
  environment: {},
  extraArgs: [],
  modelDir: "/engines/models",
  modelSha256: "a".repeat(64),
  maxVoices: 8,
  timeoutMs: 1_800_000,
  llmPolicy: "idle",
  lmsBinary: "~/.lmstudio/bin/lms",
};

/** The smallest valid arguments of each method that requires some. */
const MINIMAL = new Map<string, object>(Object.entries({
  "separate": { wavPath: "/audio/system.wav", key: "m-1" },
}));

Deno.test("global arguments have the documented defaults", () => {
  const parsed = globalArguments.parse({
    engine: "speakrs",
    binary: "/b",
    modelDir: "/m",
    modelSha256: "b".repeat(64),
  });
  assertEquals(parsed.maxVoices, 8);
  assertEquals(parsed.timeoutMs, 1_800_000);
  assertEquals(parsed.llmPolicy, "idle");
  assertEquals(parsed.lmsBinary, "~/.lmstudio/bin/lms");
  assertEquals(parsed.environment, {});
  assertEquals(parsed.extraArgs, []);
  assertEquals(parsed.clusteringThreshold, undefined);
});

Deno.test("the engine list matches the engines the extension can run", () => {
  const listed = (globalArguments.shape.engine as z.ZodEnum).options;
  assertEquals([...listed], [...ENGINE_NAMES]);
});

Deno.test("a pin must be a lowercase SHA-256", () => {
  const base = { engine: "speakrs", binary: "/b", modelDir: "/m" };
  assertEquals(
    globalArguments.safeParse({ ...base, modelSha256: "A".repeat(64) }).success,
    false,
  );
  assertEquals(
    globalArguments.safeParse({ ...base, modelSha256: "abc" }).success,
    false,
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

      const replaced = schema.parse({ ...merged, binary: "other-engine" });
      const refused = await assertRejects(
        () => execute(replaced, { globalArgs: GLOBAL_VALUES }),
        SeparatorError,
        'Unrecognized arguments: "binary"',
      );
      assertEquals(refused.message.includes("other-engine"), false);

      const described = z.toJSONSchema(schema, { io: "input" });
      assertEquals(described.additionalProperties, false);
      assertEquals(Object.keys(described.properties ?? {}), declared);
    });
  }
});

Deno.test("separate refuses a key that could name another record or path", () => {
  const { arguments: schema } = methods.separate;
  for (const key of ["", "../x", "a/b", ".hidden", "a b"]) {
    assertEquals(
      schema.safeParse({ wavPath: "/a.wav", key }).success,
      false,
      key,
    );
  }
  assertEquals(
    schema.safeParse({ wavPath: "/a.wav", key: "1796942304017-70848" }).success,
    true,
  );
});

Deno.test("the method and the record are declared", () => {
  assertEquals(Object.keys(methods), ["separate"]);
  assertEquals(methods.separate.kind, "action");
  assertEquals(Object.keys(resources), ["split"]);
  const split = resources.split.schema.shape;
  for (
    const field of [
      "segments",
      "voiceCount",
      "engine",
      "modelSha256",
      "wallMs",
      "peakMemoryBytes",
      "audio",
    ]
  ) {
    assertEquals(field in split, true, field);
  }
  const audio = split.audio.shape;
  for (const field of ["path", "sampleCount", "durationMs", "firstArrivalUs"]) {
    assertEquals(field in audio, true, field);
  }
});

Deno.test("versions and entry points match the manifest", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assertEquals(behavior.type, "@josh/voice-separator/separator");
  assertEquals(manifest.includes(`version: "${behavior.version}"`), true);
  assertEquals(
    manifest.includes("extensions/behaviors/voice_separator.ts"),
    true,
  );
});
