// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4";
import { allBehaviors } from "./exercise.ts";
import { listedArguments, writeOutArguments } from "./write_out_arguments.ts";

interface AnyBehavior {
  globalArguments: z.ZodObject;
  methods: Record<string, { arguments: z.ZodObject }>;
}
const BEHAVIORS = new URL("../extensions/behaviors/", import.meta.url).pathname;

/** The arguments of every method, then the global ones, in source order. */
const schemasOf = ({ globalArguments, methods }: AnyBehavior) =>
  [
    globalArguments,
    ...Object.values(methods).map((method) => method.arguments),
  ].map((schema) => z.toJSONSchema(schema, { io: "input" }));

Deno.test("published behaviors list every argument and work the same", async () => {
  const directory = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${directory}/_lib`);
    for (const folder of ["", "_lib/"]) {
      for await (const { isFile, name } of Deno.readDir(BEHAVIORS + folder)) {
        if (!isFile) continue;
        await Deno.copyFile(
          `${BEHAVIORS}${folder}${name}`,
          `${directory}/${folder}${name}`,
        );
      }
    }
    await writeOutArguments(directory);
    for (const [name, behavior] of Object.entries(allBehaviors)) {
      const path = `${directory}/${name}.ts`;
      const published = await import(`file://${path}`);
      const schemas = schemasOf(behavior);
      assertEquals(schemasOf(published.behavior), schemas, name);
      assertEquals(
        await listedArguments(path),
        schemas.map(({ properties }) => Object.keys(properties ?? {})),
        name,
      );
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
