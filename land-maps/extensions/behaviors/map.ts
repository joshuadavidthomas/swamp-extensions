// SPDX-License-Identifier: MIT
/**
 * Puts old land descriptions on a modern map. `locate` works out where a tract
 * lies from its township, range and section, from the sides a deed measures, or
 * both. `find_place` looks up names, `section_at` says which section a point is
 * in, and `draw` shows saved tracts over a street, topographic or aerial map.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  acresOf,
  centerOf,
  cornersOf,
  crossesItself,
  feetApart,
  feetBetween,
  type Point,
  within,
} from "./_lib/geometry.ts";
import { drawSvg, tilesOf, viewOf } from "./_lib/drawing.ts";
import {
  BACKGROUNDS,
  findSections,
  findTownship,
  osmPlaces,
  type Place,
  sectionAt,
  SURVEY_CREDIT,
  tile,
  usgsPlaces,
} from "./_lib/services.ts";
import { cornerPoint, ringOf, walk } from "./_lib/survey.ts";
import { readCall, readCorner, readPart, readTownship } from "./_lib/words.ts";

type Handle = { name: string };

/** The parts of Swamp's method context this behavior uses. */
export type Context = {
  definition: { name: string };
  signal: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  createFileWriter: (
    spec: string,
    name: string,
  ) => { writeText: (text: string) => Promise<Handle> };
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ attributes: Record<string, unknown> }[]>;
};

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/, {
  message: "Use small letters, numbers and hyphens.",
});
const State = z.string().regex(/^[A-Za-z]{2}$/, {
  message: "Give the two-letter code, such as IA.",
}).toUpperCase();
const LatLon = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});
const PointShape = z.tuple([z.number(), z.number()]);
const RingShape = z.array(PointShape).min(3);

const FindPlace = z.strictObject({
  name: z.string().min(2).describe("Such as Walnut Grove"),
  state: State.optional().describe(
    "Two letters. Needed to search the USGS names, which include places that are gone",
  ),
  county: z.string().optional(),
  limit: z.number().int().min(1).max(40).default(10),
});

const Somewhere = z.union([
  LatLon,
  z.strictObject({
    name: z.string().min(2),
    state: State,
    county: z.string().optional(),
  }),
]);
const HowFar = z.strictObject({
  name: Name.describe("What to save this as"),
  from: Somewhere.describe("A place name with its state, or a point"),
  to: Somewhere,
});

const RememberPlace = z.strictObject({
  name: z.string().min(2).describe("What people called it"),
  state: State,
  county: z.string().optional(),
  ...LatLon.shape,
  now: z.string().optional().describe("What it is called today, or is part of"),
  source: z.string().min(2).describe("Who says so, or which record"),
  note: z.string().optional(),
});

const SectionAt = z.strictObject({
  name: Name.describe("What to save this as"),
  ...LatLon.shape,
});

const Locate = z.strictObject({
  name: Name.describe("What to save the tract as"),
  label: z.string().min(1).describe("What to write on the map"),
  state: State.optional(),
  township: z.string().optional().describe("Such as 83N"),
  range: z.string().optional().describe("Such as 24W"),
  meridian: z.number().int().optional().describe(
    "The survey's number for the principal meridian. Only needed when the state has the same township twice",
  ),
  parts: z.array(z.string()).default([]).describe(
    'Pieces of sections, one to a line: "S1/2 NE1/4 Sec 11"',
  ),
  bounds: z.strictObject({
    start: z.union([z.string(), LatLon]).describe(
      'A corner, such as "SE corner of SW1/4 Sec 11", or a latitude and longitude',
    ),
    calls: z.array(z.string()).min(2).describe(
      'Each side in order: "N 45 30\' W 12 chains 44 links". It may end at a known place: "to SW corner of Sec 11", "to the beginning"',
    ),
    turn: z.number().min(-45).max(45).default(0).describe(
      "Degrees to turn the compass bearings clockwise, where the surveyor used magnetic north",
    ),
  }).optional().describe("For land described by measured sides"),
  statedAcres: z.number().positive().optional().describe(
    "Acres the deed gives, to check the drawing against",
  ),
  source: z.string().optional().describe("Where the description comes from"),
}).refine((t) => t.parts.length > 0 || t.bounds, {
  message: "Give parts of sections, bounds, or both.",
});

const Tract = z.object({
  name: z.string(),
  label: z.string(),
  state: z.string().optional(),
  township: z.string().optional().describe("The survey's own ID for it"),
  meridian: z.string().optional(),
  pieces: z.array(z.object({
    text: z.string(),
    acres: z.number(),
    ring: RingShape.describe("Longitude and latitude of each corner"),
  })),
  sections: z.array(z.object({ number: z.number(), ring: RingShape })),
  sides: z.array(z.object({
    text: z.string(),
    bearing: z.number().optional(),
    feet: z.number(),
    missedFeet: z.number().optional().describe(
      "How far the measured end is from the place the deed names",
    ),
  })),
  gapFeet: z.number().optional().describe(
    "From the end of the last side back to the start",
  ),
  acres: z.number(),
  statedAcres: z.number().optional(),
  center: LatLon,
  warnings: z.array(z.string()),
  source: z.string().optional(),
  savedAt: z.string(),
});

const Draw = z.strictObject({
  name: Name.describe("What to save the drawing as"),
  title: z.string().min(1),
  tracts: z.array(Name).default([]).describe("Names of saved tracts"),
  places: z.array(z.strictObject({
    label: z.string().min(1),
    ...LatLon.shape,
  })).default([]),
  background: z.enum(["street", "topo", "aerial"]).default("street"),
}).refine((d) => d.tracts.length + d.places.length > 0, {
  message: "Give at least one tract or place.",
});

const End = z.object({
  name: z.string(),
  kind: z.string(),
  ...LatLon.shape,
  source: z.string(),
});

const Remembered = z.object({ ...RememberPlace.shape, savedAt: z.string() });

const now = () => new Date().toISOString();
const round = (n: number) => Math.round(n * 10) / 10;
const latLon = ([lon, lat]: Point) => ({ lat, lon });
const slug = (text: string) =>
  text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 80);

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Names somebody told us, which no public map may have. */
async function remembered(
  { name, state, county }: { name: string; state?: string; county?: string },
  context: Context,
): Promise<Place[]> {
  const rows = await context.readModelData(
    context.definition.name,
    "remembered",
  );
  return rows.map((row) => Remembered.parse(row.attributes)).filter((p) =>
    same(p.name, name) && (!state || p.state === state) &&
    (!county || !p.county || same(p.county, county))
  ).map((p) => ({
    name: p.name,
    kind: p.now ? `Local name, now ${p.now}` : "Local name",
    county: p.county,
    state: p.state,
    lat: p.lat,
    lon: p.lon,
    source: "Remembered",
    id: p.source,
  }));
}

async function rememberPlace(
  args: z.infer<typeof RememberPlace>,
  context: Context,
) {
  const handle = await context.writeResource(
    "remembered",
    `remembered-${
      slug([args.name, args.county, args.state].filter(Boolean).join(" "))
    }`,
    { ...args, savedAt: now() },
  );
  return { dataHandles: [handle] };
}

/** Every place that has exactly this name. */
async function exactly(
  where: z.infer<typeof Somewhere>,
  context: Context,
): Promise<z.infer<typeof End>[]> {
  if (!("name" in where)) {
    return [{
      ...where,
      name: "The point given",
      kind: "Point",
      source: "Given",
    }];
  }
  const told = await remembered(where, context);
  if (told.length) return told;
  const { name, state, county } = where;
  const usgs = (await usgsPlaces(name, state, county, context.signal))
    .filter((p) => same(p.name, name));
  // A town beats a creek or a hill of the same name.
  const towns = usgs.filter((p) =>
    /populated place|civil|census/i.test(p.kind)
  );
  if (towns.length) return towns;
  if (usgs.length) return usgs;
  const osm = (await osmPlaces(
    [name, county && `${county} County`, state, "USA"].filter(Boolean)
      .join(", "),
    10,
    context.signal,
  )).filter((p) => same(p.name, name));
  if (osm.length) return osm;
  throw new Error(
    `No map we use has ${name}, ${state}. That doesn't make it wrong: small places often had only a local name. ` +
      "If somebody knows where it was, save it with remember_place.",
  );
}

async function howFar(args: z.infer<typeof HowFar>, context: Context) {
  const [from, to] = await Promise.all([
    exactly(args.from, context),
    exactly(args.to, context),
  ]);
  const pairs = from.flatMap((a) =>
    to.map((b) => ({
      from: a,
      to: b,
      miles: round(feetApart([a.lon, a.lat], [b.lon, b.lat]) / 5280),
    }))
  ).sort((a, b) => a.miles - b.miles);
  const [nearest] = pairs;
  const warnings = [from, to].flatMap((found) => {
    // Two services' points for one town are not two towns.
    const apart = found.filter((p) =>
      feetApart([p.lon, p.lat], [found[0].lon, found[0].lat]) > 5 * 5280
    );
    return apart.length
      ? [
        `More than one place is called ${
          found[0].name
        }. The nearest pair is used, so give the county to be sure.`,
      ]
      : [];
  });
  const handle = await context.writeResource(
    "distance",
    `distance-${args.name}`,
    {
      name: args.name,
      from: End.parse(nearest.from),
      to: End.parse(nearest.to),
      miles: nearest.miles,
      warnings,
      savedAt: now(),
    },
  );
  return { dataHandles: [handle] };
}

async function findPlace(args: z.infer<typeof FindPlace>, context: Context) {
  const { name, state, county, limit } = args;
  const asked: Promise<Place[]>[] = [
    remembered(args, context),
    ...(state ? [usgsPlaces(name, state, county, context.signal)] : []),
    osmPlaces(
      [name, county && `${county} County`, state, "USA"].filter(Boolean)
        .join(", "),
      limit,
      context.signal,
    ),
  ];
  const answers = await Promise.allSettled(asked);
  const failed = answers.flatMap((a) =>
    a.status === "rejected" ? [String(a.reason?.message ?? a.reason)] : []
  );
  // Our own saved names always answer.
  if (failed.length === answers.length - 1) {
    const [told] = answers;
    if (told.status === "rejected" || !told.value.length) {
      throw new Error(failed.join("; "));
    }
  }
  const exact = (place: { name: string }) =>
    place.name.toLowerCase() === name.toLowerCase() ? 0 : 1;
  const places = answers.flatMap((a) =>
    a.status === "fulfilled"
      ? a.value.sort((x, y) => exact(x) - exact(y)).slice(0, limit)
      : []
  );
  const handle = await context.writeResource(
    "places",
    `places-${slug([name, county, state].filter(Boolean).join(" "))}`,
    { name, state, county, places, warnings: failed, savedAt: now() },
  );
  return { dataHandles: [handle] };
}

async function whichSection(args: z.infer<typeof SectionAt>, context: Context) {
  const here: Point = [args.lon, args.lat];
  const spot = await sectionAt(here, context.signal);
  let part: string | undefined;
  if (spot?.section) {
    // The sixteenth whose middle is nearest.
    const corners = cornersOf(spot.section.ring);
    const sixteenths = [0, 1, 2, 3].flatMap((east) =>
      [0, 1, 2, 3].map((south) => ({
        text: [
          `${south % 2 ? "S" : "N"}${east % 2 ? "E" : "W"}1/4`,
          `${south > 1 ? "S" : "N"}${east > 1 ? "E" : "W"}1/4`,
        ].join(" "),
        feet: feetBetween(
          here,
          within(corners, (east + 0.5) / 4, (south + 0.5) / 4),
        ),
      }))
    );
    part = sixteenths.reduce((a, b) => b.feet < a.feet ? b : a).text;
  }
  const handle = await context.writeResource("spot", `spot-${args.name}`, {
    name: args.name,
    lat: args.lat,
    lon: args.lon,
    surveyed: spot !== null,
    township: spot?.township,
    meridian: spot?.meridian,
    section: spot?.section?.number,
    part,
    savedAt: now(),
  });
  return { dataHandles: [handle] };
}

async function locate(args: z.infer<typeof Locate>, context: Context) {
  const { bounds } = args;
  const parts = args.parts.map((text) => ({ text, ...readPart(text) }));
  const calls = bounds?.calls.map(readCall) ?? [];
  const start = typeof bounds?.start === "string"
    ? readCorner(bounds.start)
    : undefined;
  const numbers = new Set([
    ...parts.map((p) => p.section),
    ...(start ? [start.section] : []),
    ...calls.flatMap((c) => c.to && c.to !== "start" ? [c.to.section] : []),
  ]);

  let township: { id: string; meridian: string } | undefined;
  let outlines = new Map<number, Point[]>();
  if (numbers.size) {
    if (!args.state || !args.township || !args.range) {
      throw new Error("Sections need a state, township and range.");
    }
    township = await findTownship(
      args.state,
      readTownship(args.township, "NS"),
      readTownship(args.range, "EW"),
      args.meridian,
      context.signal,
    );
    outlines = await findSections(township.id, [...numbers], context.signal);
  }
  const corners = new Map(
    [...outlines].map(([number, ring]) => [number, cornersOf(ring)]),
  );

  const pieces = parts.map((part) => {
    const ring = ringOf(corners, part);
    return { text: part.text, acres: round(acresOf(ring)), ring };
  });
  const warnings: string[] = [];
  let walked: ReturnType<typeof walk> | undefined;
  if (bounds) {
    walked = walk(
      start ? cornerPoint(corners, start) : [
        (bounds.start as LatLonValue).lon,
        (bounds.start as LatLonValue).lat,
      ],
      calls,
      corners,
      bounds.turn,
    );
    const { ring, sides, gapFeet } = walked;
    pieces.push({ text: "Measured sides", acres: round(acresOf(ring)), ring });
    const around = sides.reduce((sum, side) => sum + side.feet, 0);
    const far = (feet: number) => feet > Math.max(50, around / 100);
    if (far(gapFeet)) {
      warnings.push(
        `The last side ends ${gapFeet} feet from the start. A straight line closes it.`,
      );
    }
    for (const { text, missedFeet } of sides) {
      if (missedFeet !== undefined && far(missedFeet)) {
        warnings.push(
          `"${text}" measures to a point ${missedFeet} feet from the place it names. The place was used.`,
        );
      }
    }
    if (crossesItself(ring)) {
      warnings.push(
        "The sides cross each other, so a call is probably misread.",
      );
    }
  }
  const acres = round(pieces.reduce((sum, piece) => sum + piece.acres, 0));
  const { statedAcres } = args;
  if (statedAcres && Math.abs(acres - statedAcres) > statedAcres * 0.08) {
    warnings.push(
      `The drawing holds ${acres} acres, but the description says ${statedAcres}.`,
    );
  }
  const largest = pieces.reduce((a, b) => b.acres > a.acres ? b : a);
  const handle = await context.writeResource("tract", `tract-${args.name}`, {
    name: args.name,
    label: args.label,
    state: args.state,
    township: township?.id,
    meridian: township?.meridian,
    pieces,
    sections: [...outlines].sort(([a], [b]) => a - b)
      .map(([number, ring]) => ({ number, ring })),
    sides: walked?.sides ?? [],
    gapFeet: walked?.gapFeet,
    acres,
    statedAcres,
    center: latLon(centerOf(largest.ring)),
    warnings,
    source: args.source,
    savedAt: now(),
  });
  return { dataHandles: [handle] };
}
type LatLonValue = z.infer<typeof LatLon>;

async function draw(args: z.infer<typeof Draw>, context: Context) {
  const saved = args.tracts.length
    ? await context.readModelData(context.definition.name, "tract")
    : [];
  const tracts = args.tracts.map((name) => {
    const found = saved.find((row) => row.attributes.name === name);
    if (!found) throw new Error(`No tract is saved as "${name}".`);
    return Tract.parse(found.attributes);
  });
  const sections = new Map(
    tracts.flatMap((t) =>
      t.sections.map((s) => [`${t.township} ${s.number}`, s] as const)
    ),
  );
  const marks = args.places.map((p) => ({
    label: p.label,
    at: [p.lon, p.lat] as Point,
  }));
  const view = viewOf([
    ...tracts.flatMap((t) => t.pieces.flatMap((p) => p.ring)),
    ...marks.map((m) => m.at),
  ]);
  const tiles: { x: number; y: number; href: string }[] = [];
  const waiting = tilesOf(view);
  // Two at a time: these are shared, free servers.
  await Promise.all([1, 2].map(async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { x, y } = next;
      const href = await tile(
        args.background,
        view.zoom,
        x,
        y,
        context.signal,
      );
      tiles.push({ x, y, href });
    }
  }));
  const credit = [
    BACKGROUNDS[args.background].credit,
    ...(sections.size ? [SURVEY_CREDIT] : []),
    ...(tracts.length
      ? ["Land drawn from its description, so approximate"]
      : []),
  ].join(". ") + ".";
  const svg = drawSvg({
    title: args.title,
    view,
    tiles: tiles.sort((a, b) => a.y - b.y || a.x - b.x),
    lands: tracts.map((t) => ({
      label: t.label,
      detail: `about ${Math.round(t.acres)} acres` +
        (t.statedAcres ? ` (described as ${t.statedAcres})` : ""),
      rings: t.pieces.map((p) => p.ring),
    })),
    lines: [...sections.values()].map((s) => ({
      label: `Section ${s.number}`,
      ring: s.ring,
    })),
    marks,
    credit,
  });
  const file = await context.createFileWriter("map", `map-${args.name}`)
    .writeText(svg);
  const drawing = await context.writeResource(
    "drawing",
    `drawing-${args.name}`,
    {
      ...args,
      file: file.name,
      credit,
      savedAt: now(),
    },
  );
  return { dataHandles: [drawing, file] };
}

const keep = { lifetime: "infinite" as const, garbageCollection: 100 };

export const behavior = {
  type: "@josh/land-maps/map",
  version: "2026.12.24.2",
  description:
    "Old land descriptions on a modern map: finds places, works out where a tract lies from its sections or measured sides, and draws it. Free, with no key.",
  globalArguments: z.object({}),
  resources: {
    places: {
      description: "What a place name could be",
      schema: z.object({
        name: z.string(),
        state: z.string().optional(),
        county: z.string().optional(),
        places: z.array(z.object({
          name: z.string(),
          kind: z.string(),
          county: z.string().optional(),
          state: z.string().optional(),
          lat: z.number(),
          lon: z.number(),
          source: z.enum(["USGS", "OpenStreetMap", "Remembered"]),
          id: z.string(),
        })),
        warnings: z.array(z.string()),
        savedAt: z.string(),
      }),
      ...keep,
    },
    remembered: {
      description: "A name people used that maps may not have",
      schema: Remembered,
      ...keep,
    },
    distance: {
      description: "How far apart two places are",
      schema: z.object({
        name: z.string(),
        from: End,
        to: End,
        miles: z.number().describe("In a straight line, not by road"),
        warnings: z.array(z.string()),
        savedAt: z.string(),
      }),
      ...keep,
    },
    spot: {
      description: "The township and section a point is in",
      schema: z.object({
        name: z.string(),
        ...LatLon.shape,
        surveyed: z.boolean().describe(
          "False where the federal survey never went",
        ),
        township: z.string().optional(),
        meridian: z.string().optional(),
        section: z.number().optional(),
        part: z.string().optional(),
        savedAt: z.string(),
      }),
      ...keep,
    },
    tract: {
      description: "A piece of land and its shape",
      schema: Tract,
      ...keep,
    },
    drawing: {
      description: "What a map shows",
      schema: z.object({
        ...Draw.shape,
        file: z.string(),
        credit: z.string(),
        savedAt: z.string(),
      }),
      ...keep,
    },
  },
  files: {
    map: {
      description: "The map, as one SVG file that needs nothing else",
      contentType: "image/svg+xml",
      ...keep,
    },
  },
  methods: {
    find_place: {
      kind: "read",
      description:
        "Look up a place by name: names you saved, the USGS names, which include places that are gone, and OpenStreetMap",
      arguments: FindPlace,
      execute: findPlace,
    },
    how_far: {
      kind: "read",
      description:
        "Measure the straight line between two places, to tell two names for one neighborhood from two different places",
      arguments: HowFar,
      execute: howFar,
    },
    remember_place: {
      kind: "update",
      description:
        "Save a name people used that maps don't have, with where it was and who says so. find_place and how_far then know it",
      arguments: RememberPlace,
      execute: rememberPlace,
    },
    section_at: {
      kind: "read",
      description:
        "Say which township, section and quarter of a quarter a point is in",
      arguments: SectionAt,
      execute: whichSection,
    },
    locate: {
      kind: "read",
      description:
        "Work out where a tract lies from parts of sections, from a deed's measured sides, or both, and save its shape and acres",
      arguments: Locate,
      execute: locate,
    },
    draw: {
      kind: "read",
      description:
        "Draw saved tracts and places over a street, topographic or aerial map",
      arguments: Draw,
      execute: draw,
    },
  },
};
