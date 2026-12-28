import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as census1950, linesFor } from "./census_1950.ts";

Deno.test("archives/census-1950 declares its slash-scoped type and matches household lines", () => {
  assertEquals(census1950.type, "@josh/genealogy/archives/census-1950");
  assertEquals(
    linesFor("Example", {
      state: "OH",
      county: "Example",
      ed: "1-1",
      image: "1",
      transcribe: [
        { name: "John Example", row: 1 },
        { name: "Mary Example", row: 2 },
        { name: "Other Person", row: 3 },
      ],
    }).length,
    2,
  );
});
