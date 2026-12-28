import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as newspapersCom } from "./newspapers_com.ts";

Deno.test("archives/newspapers-com declares its slash-scoped type and validates search/download args", () => {
  assertEquals(newspapersCom.type, "@josh/genealogy/archives/newspapers-com");
  assertEquals(
    newspapersCom.methods.search.arguments.safeParse({
      text: "Ann Example",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    newspapersCom.methods.search.arguments.safeParse({ by: "tester" }).success,
    false,
  );
  assertEquals(
    newspapersCom.methods.download.arguments.safeParse({
      id: "12345678",
      by: "tester",
    }).success,
    true,
  );
});
