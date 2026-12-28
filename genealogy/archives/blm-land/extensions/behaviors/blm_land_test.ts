import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import type { JsonRecord } from "../../../../_shared/runtime.ts";
import { behavior as blm, cardsOn, hitsOn, searchUrl } from "./blm_land.ts";

type Data = JsonRecord;
/** As the page's text comes out, cut down. */
const patents = `1-2 of 2 results
View Details
Patent Details:
Name(s):
EXAMPLE PERSON (Patentee)
Date:
11-01-1859
State:
Missouri
County:
Lawrence
Document#:
25508
Document Type:
State Volume
Accession #:
STA-MO0000__.001
Page Count:
1
Land Description:
Meridian\tTownship\tRange\tSection(s)\tSubdivision
5th PM\t0290N\t0250W\t7\tNESE
View Details
Survey Details:
Name(s):
OTHER PERSON
Document Type:
Original Survey
Survey Title:
-----
Approved/Accepted Date:
-----
State:
Missouri
Land Description:
Meridian\tTownship\tRange\tBoundary
5th PM\t0630N\t0140W\tSubdivisional`;

Deno.test("BLM: cards on the page are matched with their numbers, or not at all", () => {
  const [patent, survey] = hitsOn({ body: patents, ids: ["11", "22"] });
  assertEquals([patent.id, patent.title], ["11", "EXAMPLE PERSON (Patentee)"]);
  assertStringIncludes(patent.preview, "Lawrence, Missouri");
  assertStringIncludes(patent.preview, "5th PM 0290N 0250W 7 NESE");
  // A survey's name is the surveyor's.
  assertEquals(
    survey.title,
    "Original Survey: 5th PM 0630N 0140W Subdivisional",
  );
  assertStringIncludes(survey.preview, "surveyor OTHER PERSON");
  assertThrows(() => hitsOn({ body: patents, ids: ["11"] }), Error, "for 1");
  assertEquals(cardsOn("1-0 of 0 results"), []);
});

Deno.test("BLM: a search asks for the exact name unless told otherwise", () => {
  const asks = (over: Data) =>
    decodeURIComponent(
      searchUrl(blm.methods.search.arguments.parse({ by: "a", ...over })).hash,
    );
  assertStringIncludes(
    asks({ name: "Example Person", state: "mo" }),
    's-name="Example+Person"&documenttype=Patent&geostatecodes=MO',
  );
  assertStringIncludes(
    asks({ name: "Example Person", loose: true }),
    "s-name=Example+Person&",
  );
  for (
    const bad of [
      {},
      { county: "Adair" },
      { kind: "survey", name: "Person" },
      { name: "Person", state: "Missouri" },
    ]
  ) {
    assertEquals(
      blm.methods.search.arguments.safeParse({ by: "a", ...bad }).success,
      false,
    );
  }
});
