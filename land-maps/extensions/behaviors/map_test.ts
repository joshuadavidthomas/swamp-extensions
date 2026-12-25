// SPDX-License-Identifier: MIT
import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.14";
import {
  acresOf,
  cornersOf,
  crossesItself,
  plane,
  type Point,
} from "./_lib/geometry.ts";
import { tilesOf, viewOf } from "./_lib/drawing.ts";
import { behavior, type Context } from "./map.ts";

const { locate, draw, find_place, section_at, how_far, remember_place } =
  behavior.methods;
const CORNER: Point = [-93.6, 42];
const { toPoint } = plane(CORNER);
const MILE = 5280;
/** A mile-square section, with the extra points the survey puts on its sides. */
const SECTION: Point[] = ([
  [0, 0],
  [0, MILE / 2],
  [0, MILE],
  [MILE / 2, MILE],
  [MILE, MILE],
  [MILE, 0],
  [MILE / 2, 0],
] as [number, number][]).map(toPoint);

const TOWNSHIP = {
  PLSSID: "IA050830N0240W0",
  PRINMER: "5th Meridian",
  PRINMERCD: "05",
  TWNSHPLAB: "83N 24W",
  STATEABBR: "IA",
};
const feature = (properties: unknown, coordinates?: Point[]) => ({
  properties,
  geometry: coordinates
    ? { type: "Polygon", coordinates: [[...coordinates, coordinates[0]]] }
    : null,
});

async function withServices(
  answers: Record<string, unknown>,
  body: (asked: string[]) => Promise<void>,
) {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (input) => {
    const url = String(input);
    asked.push(url);
    const found = Object.entries(answers).find(([part]) => url.includes(part));
    if (!found) return Promise.resolve(new Response("", { status: 404 }));
    return Promise.resolve(
      found[1] instanceof Uint8Array
        ? new Response(found[1] as Uint8Array<ArrayBuffer>, {
          headers: { "content-type": "image/png" },
        })
        : Response.json(found[1]),
    );
  };
  try {
    await body(asked);
  } finally {
    globalThis.fetch = real;
  }
}

const SURVEYED = {
  "MapServer/1/query": { features: [feature(TOWNSHIP)] },
  "MapServer/2/query": {
    features: [feature({ FRSTDIVNO: "11", FRSTDIVTYP: "SN" }, SECTION)],
  },
};

function fakeContext() {
  const data = new Map<
    string,
    { spec: string; attributes: Record<string, unknown> }
  >();
  const files = new Map<string, string>();
  const context: Context = {
    definition: { name: "land" },
    signal: new AbortController().signal,
    writeResource: (spec, name, attributes) => {
      const { schema } =
        behavior.resources[spec as keyof typeof behavior.resources];
      data.set(name, { spec, attributes: schema.parse(attributes) });
      return Promise.resolve({ name });
    },
    createFileWriter: (_, name) => ({
      writeText: (text) => {
        files.set(name, text);
        return Promise.resolve({ name });
      },
    }),
    readModelData: (_, spec) =>
      Promise.resolve([...data.values()].filter((d) => d.spec === spec)),
  };
  return { context, data, files };
}

const at = { state: "ia", township: "83N", range: "24W" };

Deno.test("a square mile is 640 acres, and its corners are found among other points", () => {
  assertAlmostEquals(acresOf(SECTION), 640, 0.1);
  assertEquals(cornersOf(SECTION), {
    sw: SECTION[0],
    nw: SECTION[2],
    ne: SECTION[4],
    se: SECTION[5],
  });
});

Deno.test("sides that cross are noticed", () => {
  const ring = (feet: [number, number][]) => feet.map(toPoint);
  assertEquals(crossesItself(ring([[0, 0], [9, 0], [9, 9], [0, 9]])), false);
  assertEquals(crossesItself(ring([[0, 0], [9, 9], [9, 0], [0, 9]])), true);
});

Deno.test("locate adds up parts and measured sides", async () => {
  const { context, data } = fakeContext();
  await withServices(SURVEYED, async (asked) => {
    await locate.execute(
      locate.arguments.parse({
        ...at,
        name: "home-place",
        label: "Home place",
        parts: ["NW1/4 Sec 11"],
        bounds: {
          start: "SE corner of SW1/4 Sec 11",
          calls: [
            "N 20 chains",
            "W 40 chains to a black oak",
            "S 20 chains to SW corner of Sec 11",
            "to the beginning",
          ],
        },
        statedAcres: 240,
      }),
      context,
    );
    assert(asked[0].includes("STATEABBR%3D%27IA%27"));
  });
  const tract = data.get("tract-home-place")!.attributes;
  assertAlmostEquals(tract.acres as number, 240, 0.2);
  assertEquals(tract.gapFeet, 0);
  assertEquals(tract.warnings, []);
  assertEquals(tract.township, TOWNSHIP.PLSSID);
});

Deno.test("locate says when a deed's numbers don't work", async () => {
  const { context, data } = fakeContext();
  await withServices({}, (asked) =>
    locate.execute(
      locate.arguments.parse({
        name: "bad-deed",
        label: "Bad deed",
        bounds: {
          start: { lat: 36, lon: -86 },
          calls: ["N 40 poles", "E 40 poles", "S 20 poles"],
        },
        statedAcres: 10,
      }),
      context,
    ).then(() => assertEquals(asked, [])));
  const warnings = data.get("tract-bad-deed")!.attributes.warnings as string[];
  assertEquals(warnings.length, 2);
  assert(/ends 73\d feet from the start/.test(warnings[0]), warnings[0]);
  assert(warnings[1].includes("7.5 acres, but the description says 10"));
});

Deno.test("locate explains land outside the survey, and a doubled township", async () => {
  const { context } = fakeContext();
  const args = locate.arguments.parse({
    ...at,
    name: "x",
    label: "X",
    parts: ["NW1/4 Sec 11"],
  });
  await withServices(
    { "MapServer/1/query": { features: [] } },
    async () => {
      await assertRejects(
        () => locate.execute(args, context),
        Error,
        "no such township in IA",
      );
    },
  );
  await withServices({
    "MapServer/1/query": {
      features: [
        feature(TOWNSHIP),
        feature({ ...TOWNSHIP, PRINMER: "Other", PRINMERCD: "16" }),
      ],
    },
  }, async () => {
    await assertRejects(
      () => locate.execute(args, context),
      Error,
      "16 (Other",
    );
  });
  await withServices(
    { "MapServer/1/query": { error: { message: "Bad where" } } },
    async () => {
      await assertRejects(
        () => locate.execute(args, context),
        Error,
        "Bad where",
      );
    },
  );
});

Deno.test("draw makes one file that asks for nothing else", async () => {
  const { context, files, data } = fakeContext();
  await withServices({
    ...SURVEYED,
    "tile.openstreetmap.org": new Uint8Array([1, 2, 3]),
  }, async () => {
    await locate.execute(
      locate.arguments.parse({
        ...at,
        name: "farm",
        label: "Smith & Sons",
        parts: ["NW1/4 Sec 11"],
      }),
      context,
    );
    await draw.execute(
      draw.arguments.parse({
        name: "farm",
        title: "The <old> farm",
        tracts: ["farm"],
        places: [{ label: "Church", lat: 42.01, lon: -93.59 }],
      }),
      context,
    );
    await assertRejects(
      () =>
        draw.execute(
          draw.arguments.parse({ name: "y", title: "Y", tracts: ["nope"] }),
          context,
        ),
      Error,
      'No tract is saved as "nope"',
    );
  });
  const svg = files.get("map-farm")!;
  for (
    const text of [
      "Smith &amp; Sons",
      "The &lt;old&gt; farm",
      "Section 11",
      "Church",
      "about 160 acres",
      "© OpenStreetMap contributors",
      "data:image/png;base64,AQID",
    ]
  ) assert(svg.includes(text), text);
  assertEquals(/(href|src)="https?:/.test(svg), false);
  assertEquals(data.get("drawing-farm")!.attributes.file, "map-farm");
});

Deno.test("a drawing never asks for many map squares", () => {
  const ways: Point[][] = [
    [CORNER],
    SECTION,
    [[-93, 42], [-88, 30]],
    [[-120, 48], [-70, 25]],
  ];
  for (const points of ways) {
    const count = tilesOf(viewOf(points)).length;
    assert(count > 0 && count <= 25, String(count));
  }
});

Deno.test("find_place joins both sources and keeps going when one fails", async () => {
  const { context, data } = fakeContext();
  const args = find_place.arguments.parse({
    name: "Walnut Grove",
    state: "IA",
  });
  await withServices({
    "geonames/MapServer/12/": {
      features: [{
        properties: {
          gaz_id: 7,
          gaz_name: "Walnut Grove Post Office",
          gaz_featureclass: "Post Office",
          state_alpha: "IA",
          county_name: "Story",
        },
        geometry: { type: "MultiPoint", coordinates: [[-93.6, 42]] },
      }],
    },
    geonames: { features: [] },
  }, async () => {
    await find_place.execute(args, context);
  });
  const { places, warnings } = data.get("places-walnut-grove-ia")!
    .attributes as { places: { kind: string }[]; warnings: string[] };
  assertEquals(places.map((p) => p.kind), ["Historical Post Office"]);
  assertEquals(warnings, ["nominatim.openstreetmap.org answered 404"]);
});

Deno.test("section_at names the quarter of the quarter", async () => {
  const { context, data } = fakeContext();
  const [lon, lat] = toPoint([MILE * 0.3, MILE * 0.8]);
  await withServices(SURVEYED, async () => {
    await section_at.execute(
      section_at.arguments.parse({ name: "stone", lat, lon }),
      context,
    );
  });
  const spot = data.get("spot-stone")!.attributes;
  assertEquals([spot.section, spot.part], [11, "NE1/4 NW1/4"]);
});

const named = (name: string, lon: number, lat: number, county = "Story") => ({
  properties: {
    gaz_id: 1,
    gaz_name: name,
    gaz_featureclass: "Populated Place",
    state_alpha: "IA",
    county_name: county,
  },
  geometry: { type: "MultiPoint", coordinates: [[lon, lat]] },
});

Deno.test("a name no map has is explained, then known once somebody says where it was", async () => {
  const { context, data } = fakeContext();
  const args = how_far.arguments.parse({
    name: "store",
    from: { name: "Miller's Store", state: "IA" },
    to: { name: "Ames", state: "IA" },
  });
  await withServices({
    "geonames/MapServer/3/query?outSR=4326&f=geojson&where=UPPER%28gaz_name%29+LIKE+%27%25AMES":
      {
        features: [
          named("Ames", -93.62, 42.03),
          named("Ames Junction", -93, 42),
        ],
      },
    geonames: { features: [] },
    "nominatim.openstreetmap.org": [],
  }, async () => {
    await assertRejects(
      () => how_far.execute(args, context),
      Error,
      "That doesn't make it wrong",
    );
    await remember_place.execute(
      remember_place.arguments.parse({
        name: "Miller's Store",
        state: "IA",
        lat: 42.03,
        lon: -93.6,
        now: "part of Ames",
        source: "A grandchild who lived there",
      }),
      context,
    );
    await how_far.execute(args, context);
    await find_place.execute(
      find_place.arguments.parse({ name: "miller's store", state: "IA" }),
      context,
    );
  });
  const { miles, from, warnings } = data.get("distance-store")!.attributes as {
    miles: number;
    from: { kind: string };
    warnings: string[];
  };
  assertEquals([miles, from.kind, warnings], [
    1,
    "Local name, now part of Ames",
    [],
  ]);
  const { places } = data.get("places-miller-s-store-ia")!.attributes as {
    places: { source: string }[];
  };
  assertEquals(places.map((p) => p.source), ["Remembered"]);
});

Deno.test("how_far warns when a name belongs to two places", async () => {
  const { context, data } = fakeContext();
  await withServices({
    "geonames/MapServer/3/": {
      features: [
        named("Union", -93.6, 42),
        named("Union", -95.6, 42, "Shelby"),
      ],
    },
    geonames: { features: [] },
  }, async () => {
    await how_far.execute(
      how_far.arguments.parse({
        name: "union",
        from: { name: "Union", state: "IA" },
        to: { lat: 42.1, lon: -93.6 },
      }),
      context,
    );
  });
  const { miles, warnings } = data.get("distance-union")!.attributes as {
    miles: number;
    warnings: string[];
  };
  assertEquals([miles, warnings.length], [6.9, 1]);
});
