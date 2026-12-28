import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as locNewspapers } from "./loc_newspapers.ts";

Deno.test("archives/loc-newspapers declares its slash-scoped type and validates search args", () => {
  assertEquals(locNewspapers.type, "@josh/genealogy/archives/loc-newspapers");
  const parsed = locNewspapers.methods.search.arguments.safeParse({
    text: "John Example",
    place: "Ohio",
    by: "tester",
  });
  assertEquals(parsed.success, true);
  if (parsed.success) assertEquals(parsed.data.place, "ohio");
  assertEquals(
    locNewspapers.methods.search.arguments.safeParse({ by: "tester" }).success,
    false,
  );
});
