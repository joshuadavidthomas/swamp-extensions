import { assertEquals } from "jsr:@std/assert@1.0.15";
import { address, behavior as fold3, fileScript, namedAfter } from "./fold3.ts";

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

Deno.test("archives/fold3 file listing reports honest truncation when scroll polling caps or misses total", () => {
  const script = fileScript("12345");
  assertEquals(script.includes("polls >= 60"), true);
  assertEquals(script.includes("truncated"), true);

  const complete = fold3.resources.file.schema.parse({
    id: "12345",
    url: "https://www.fold3.com/file/12345",
    title: "Service File",
    total: 2,
    images: ["1", "2"],
    truncated: false,
    info: "Total Images 2",
    at: "2026-12-28T00:00:00Z",
  });
  assertEquals(complete.truncated, false);
  assertEquals(complete.reason, undefined);

  const partial = fold3.resources.file.schema.parse({
    id: "12345",
    url: "https://www.fold3.com/file/12345",
    title: "Service File",
    total: 120,
    images: ["1", "2"],
    truncated: true,
    reason: "Loaded 2 of 120 images before scrolling stopped",
    info: "Total Images 120",
    at: "2026-12-28T00:00:00Z",
  });
  assertEquals(partial.truncated, true);
  assertEquals(
    partial.reason,
    "Loaded 2 of 120 images before scrolling stopped",
  );
});
