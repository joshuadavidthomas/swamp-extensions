import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as familysearch } from "./familysearch.ts";

Deno.test("archives/familysearch declares its slash-scoped type and validates record search args", () => {
  assertEquals(familysearch.type, "@josh/genealogy/archives/familysearch");
  assertEquals(
    familysearch.methods.search_records.arguments.safeParse({
      surname: "Example",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.search_records.arguments.safeParse({
      by: "tester",
    }).success,
    false,
  );
  assertEquals(
    familysearch.methods.download.arguments.safeParse({
      id: "3:1:3Q9M-CS4K-1234",
      by: "tester",
    }).success,
    true,
  );
  assertEquals("by" in familysearch.methods.open_page.arguments.shape, true);
  assertEquals(
    familysearch.methods.open_page.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.open_page.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
    }).success,
    true,
  );
  assertEquals("by" in familysearch.methods.open_image.arguments.shape, true);
  assertEquals(
    familysearch.methods.open_image.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      image: 42,
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.open_image.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      image: 42,
    }).success,
    true,
  );
});
