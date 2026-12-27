import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as locNewspapers } from "./loc_newspapers.ts";

Deno.test("archives/loc-newspapers declares its slash-scoped type and validates search args", () => {
  assertEquals(locNewspapers.type, "@josh/genealogy/archives/loc-newspapers");
  assertEquals(
    locNewspapers.methods.search.arguments.safeParse({
      text: "John Example",
      state: "Ohio",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    locNewspapers.methods.search.arguments.safeParse({ by: "tester" }).success,
    false,
  );
});
