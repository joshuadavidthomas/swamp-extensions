import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as findagrave, Search, searchUrl } from "./findagrave.ts";

Deno.test("archives/findagrave declares its slash-scoped type and builds memorial search URLs", () => {
  assertEquals(findagrave.type, "@josh/genealogy/archives/findagrave");
  const parsed = Search.parse({
    first: "Ann",
    last: "Example",
    place: "Ohio",
    by: "tester",
  });
  const url = searchUrl(parsed);
  assertEquals(url.href.includes("findagrave.com"), true);
  assertEquals(url.href.includes("Example"), true);
});
