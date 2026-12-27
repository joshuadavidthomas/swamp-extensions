import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import {
  parsePlace,
  PlaceInput,
  readPlace,
  samePlace,
} from "../../../_shared/domain/places.ts";

const known = (raw: string) => {
  const { county, state, country } = parsePlace(raw)!;
  return [county, state, country];
};

Deno.test("a place is split, and named only as far as its words say", () => {
  assertEquals(parsePlace("Exampleville, Example County, Ohio"), {
    raw: "Exampleville, Example County, Ohio",
    parts: ["Exampleville", "Example County", "Ohio"],
    county: "Example County",
    state: "Ohio",
  });
  const no = undefined;
  assertEquals(known("Example Co., Ohio, USA"), [
    "Example County",
    "Ohio",
    "United States",
  ]);
  assertEquals(known("Exampleville, Ohio"), [no, "Ohio", no]);
  assertEquals(known("Exampleville"), [no, no, no]);
  assertEquals(known("Exampleville, England"), [no, no, "England"]);
  // Which of the two counties, or which Georgia, nobody has said.
  assertEquals(known("Sample or Example County, Ohio"), [no, "Ohio", no]);
  assertEquals(known("near Example County, Ohio"), [no, "Ohio", no]);
  assertEquals(known("Georgia"), [no, no, no]);
  assertEquals(known("Example County, Georgia")[1], "Georgia");
  assertEquals(known("Example County, Virginia (now West Virginia)"), [
    "Example County",
    "Virginia",
    no,
  ]);
});

Deno.test("two places in one stay words, and an agent is told so", () => {
  const raw = "Sampleton, Ohio; Exampleville, Iowa";
  assertEquals(readPlace(raw), { raw, parts: [] });
  const { error } = PlaceInput.safeParse(raw);
  assertStringIncludes(error!.issues[0].message, "isn't one place");
  assertEquals(PlaceInput.parse({ raw, parts: [] }), { raw, parts: [] });
});

Deno.test("reading a saved place never fails, and reading it again changes nothing", () => {
  for (const odd of [null, undefined, "", " ", 3, [], {}, { raw: "" }]) {
    assertEquals(readPlace(odd), undefined, JSON.stringify(odd));
  }
  for (const raw of [",", "?", "1880", "Ohio; Iowa", "Ohio", "A, B, C"]) {
    const place = readPlace(raw)!;
    assertEquals(place.raw, raw);
    assertEquals(readPlace(JSON.parse(JSON.stringify(place))), place);
    assertEquals(PlaceInput.parse(place), place);
  }
});

Deno.test("only capitals and spaces don't matter between two places", () => {
  const same = (a: string, b: string) => samePlace(readPlace(a), readPlace(b));
  assertEquals(same("Exampleville,  Ohio", "exampleville, ohio"), true);
  assertEquals(
    same("Exampleville, Ohio", "Exampleville (now gone), Ohio"),
    false,
  );
});
