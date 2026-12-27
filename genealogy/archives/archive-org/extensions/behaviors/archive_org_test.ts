import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as archiveOrg } from "./archive_org.ts";

Deno.test("archives/archive-org declares its slash-scoped Swamp type and search schemas", () => {
  assertEquals(archiveOrg.type, "@josh/genealogy/archives/archive-org");
  assertEquals(
    archiveOrg.methods.search.arguments.safeParse({
      text: "Barren County",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    archiveOrg.methods.search.arguments.safeParse({ by: "tester" }).success,
    false,
  );
  assertEquals(
    archiveOrg.methods.search_inside.arguments.safeParse({
      item: "historyofbarren00",
      text: "Example",
      by: "tester",
    }).success,
    true,
  );
});
