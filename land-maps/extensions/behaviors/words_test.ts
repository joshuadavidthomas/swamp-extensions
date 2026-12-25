// SPDX-License-Identifier: MIT
import {
  assertAlmostEquals,
  assertEquals,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import {
  readCall,
  readCorner,
  readDistance,
  readPart,
  readTownship,
} from "./_lib/words.ts";

Deno.test("parts of sections read the same however they are written", () => {
  const box = { west: 0.5, east: 1, north: 0.25, south: 0.5 };
  for (
    const text of [
      "S1/2 NE1/4 Sec 11",
      "S½NE¼ §11",
      "S2NE Section 11",
      "the south half of the northeast quarter of section 11",
      "South half of the North East fourth of Sec. No. 11",
    ]
  ) assertEquals(readPart(text), { section: 11, box }, text);
  assertEquals(readPart("SW1/4 SW1/4 Sec 1").box, {
    west: 0,
    east: 0.25,
    north: 0.75,
    south: 1,
  });
  assertEquals(readPart("All of Section 5").box, {
    west: 0,
    east: 1,
    north: 0,
    south: 1,
  });
});

Deno.test("a part we can't read is refused, never guessed", () => {
  for (
    const [text, why] of [
      ["NE1/4", "no section"],
      ["NE1/4 Sec 40", "1 to 36"],
      ["Lot 3 Sec 5", "lots"],
      ["NE1/4 and SW1/4 Sec 5", "more than one"],
      ["NE1/4, SW1/4 Sec 5", "more than one"],
      ["N Sec 5", "Can't read"],
      ["NE1/2 Sec 5", "Can't read"],
      ["W1/4 Sec 5", "Can't read"],
      ["E3/4 Sec 5", "Can't read"],
    ]
  ) assertThrows(() => readPart(text), Error, why, text);
});

Deno.test("corners belong to the part they name", () => {
  assertEquals(readCorner("SE corner of the SW1/4 of Sec 11"), {
    section: 11,
    east: 0.5,
    south: 1,
  });
  assertEquals(readCorner("the northwest cor. of section 4"), {
    section: 4,
    east: 0,
    south: 0,
  });
  assertThrows(
    () => readCorner("the old mill"),
    Error,
    "Can't read the corner",
  );
});

Deno.test("distances add up in old units", () => {
  assertAlmostEquals(readDistance("12 chains 44 links"), 821.04, 1e-6);
  assertAlmostEquals(readDistance("12 ch. and 44 l."), 821.04, 1e-6);
  assertEquals(readDistance("40 poles"), 660);
  assertEquals(readDistance("2 1/2 rods"), 41.25);
  assertEquals(readDistance("1/2 mile"), 2640);
  for (const text of ["12", "12 cubits", "12 chains 4", ""]) {
    assertThrows(() => readDistance(text), Error, "Can't read the distance");
  }
});

Deno.test("calls turn compass directions into bearings", () => {
  const bearing = (text: string) => readCall(text).bearing;
  assertEquals(bearing("N 45 E 10 ch"), 45);
  assertEquals(bearing("Thence N 45° 30' W 12 chains 44 links"), 314.5);
  assertEquals(bearing("S45E, 10 chains"), 135);
  assertEquals(bearing("South 70 1/2 degrees West 10 poles"), 250.5);
  assertEquals(bearing("due west 10 chains"), 270);
  assertEquals(bearing("North 10 chains"), 0);
  assertEquals(readCall("N 61 W 6 chains to a black oak").to, undefined);
  assertThrows(() => readCall("N 95 E 10 ch"), Error, "more than 90");
  assertThrows(() => readCall("along the creek"), Error, "direction");
  assertThrows(() => readCall("to a stake"), Error, "can't tell where");
});

Deno.test("calls know the places they run to", () => {
  assertEquals(readCall("S 44 W 16 ch to SW corner of Sec 11").to, {
    section: 11,
    east: 0,
    south: 1,
  });
  assertEquals(
    readCall("east 40 chains to the place of beginning").to,
    "start",
  );
  assertEquals(readCall("to the beginning"), {
    text: "to the beginning",
    to: "start",
  });
});

Deno.test("townships match the survey's own columns", () => {
  assertEquals(readTownship("T83N", "NS"), {
    number: "083",
    fraction: "0",
    direction: "N",
  });
  assertEquals(readTownship("4 1/2 W", "EW").fraction, "2");
  assertThrows(() => readTownship("24W", "NS"), Error, "Can't read");
});
