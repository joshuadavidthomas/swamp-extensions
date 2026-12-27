import { assertEquals } from "jsr:@std/assert@1.0.15";
import { address, behavior as fold3, namedAfter } from "./fold3.ts";

Deno.test("archives/fold3 declares its slash-scoped type, builds search URLs, and matches file titles", () => {
  assertEquals(fold3.type, "@josh/genealogy/archives/fold3");
  assertEquals(
    address({ name: "Ann Example", war: "US Civil War" }),
    "https://www.fold3.com/search?docQuery=(fieldedKeywords:!((texts:!(Ann+Example),type:full-name)),filters:!((type:military.conflict,values:!((label:US+Civil+War,value:US+Civil+War)))))",
  );
  assertEquals(
    fold3.methods.search.arguments.safeParse({ by: "tester" }).success,
    false,
  );
  assertEquals(
    namedAfter(
      "Company C B - Example Ann.jpg",
      "Company C,B - Example, Ann - US, Civil War Pensions Index - Fold3",
    ),
    true,
  );
});
