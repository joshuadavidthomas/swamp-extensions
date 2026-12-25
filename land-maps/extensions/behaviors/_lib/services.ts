// SPDX-License-Identifier: MIT
/** The free public services the maps come from. None needs a key. @module */
import type { Point, Ring } from "./geometry.ts";
import { acresOf } from "./geometry.ts";

const SURVEY =
  "https://gis.blm.gov/arcgis/rest/services/Cadastral/BLM_Natl_PLSS_CadNSDI/MapServer";
const NAMES =
  "https://carto.nationalmap.gov/arcgis/rest/services/geonames/MapServer";
const USGS_TILES = "https://basemap.nationalmap.gov/arcgis/rest/services";
export const SURVEY_CREDIT = "Survey lines: Bureau of Land Management";

/** OpenStreetMap asks programs to say what they are. */
const HEADERS = { "user-agent": "swamp-land-maps/1.0" };

async function ask(url: URL, signal: AbortSignal): Promise<Response> {
  for (let tries = 1;; tries++) {
    let problem: string;
    try {
      const response = await fetch(url, {
        headers: HEADERS,
        signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      });
      if (response.ok) return response;
      await response.body?.cancel();
      problem = `answered ${response.status}`;
      if (response.status < 500) tries = 3;
    } catch (error) {
      signal.throwIfAborted();
      problem = error instanceof Error ? error.message : String(error);
    }
    if (tries >= 3) throw new Error(`${url.host} ${problem}`);
    await new Promise((done) => setTimeout(done, tries * 1000));
  }
}

type Feature<P> = {
  properties: P;
  geometry:
    | { type: "Polygon"; coordinates: Ring[] }
    | { type: "MultiPolygon"; coordinates: Ring[][] }
    | { type: "MultiPoint"; coordinates: Point[] }
    | null;
};

async function query<P>(
  service: string,
  layer: number,
  search: Record<string, string>,
  signal: AbortSignal,
): Promise<Feature<P>[]> {
  const url = new URL(`${service}/${layer}/query`);
  url.search = new URLSearchParams({ outSR: "4326", f: "geojson", ...search })
    .toString();
  const answer = await (await ask(url, signal)).json();
  // A refused query still answers 200.
  if (!Array.isArray(answer.features)) {
    throw new Error(
      `${url.host}: ${answer.error?.message ?? "an answer without features"}`,
    );
  }
  return answer.features;
}

/** The outline, without the repeated last point. */
function outline(feature: Feature<unknown>): Ring | null {
  const shape = feature.geometry;
  const rings = shape?.type === "Polygon"
    ? [shape.coordinates[0]]
    : shape?.type === "MultiPolygon"
    ? shape.coordinates.map(([outer]) => outer)
    : [];
  const [largest] = rings.map((r) => r.slice(0, -1)).filter((r) => r.length > 2)
    .sort((a, b) => acresOf(b) - acresOf(a));
  return largest ?? null;
}

type TownshipRow = { PLSSID: string; PRINMER: string; PRINMERCD: string };
export type Township = { id: string; meridian: string };
type Numbered = { number: string; fraction: string; direction: string };

export async function findTownship(
  state: string,
  township: Numbered,
  range: Numbered,
  meridian: number | undefined,
  signal: AbortSignal,
): Promise<Township> {
  const rows = await query<TownshipRow>(SURVEY, 1, {
    where: [
      `STATEABBR='${state}'`,
      `TWNSHPNO='${township.number}'`,
      `TWNSHPFRAC='${township.fraction}'`,
      `TWNSHPDIR='${township.direction}'`,
      `RANGENO='${range.number}'`,
      `RANGEFRAC='${range.fraction}'`,
      `RANGEDIR='${range.direction}'`,
    ].join(" AND "),
    outFields: "PLSSID,PRINMER,PRINMERCD",
    returnGeometry: "false",
  }, signal);
  const found = rows.map((r) => r.properties).filter((r) =>
    meridian === undefined || Number(r.PRINMERCD) === meridian
  );
  if (found.length === 0) {
    throw new Error(
      `The federal survey has no such township in ${state}. ` +
        "The first colonies, Kentucky, Tennessee, Texas and a few others were never " +
        "surveyed this way: there, give bounds that start from a latitude and longitude.",
    );
  }
  if (found.length > 1) {
    throw new Error(
      `${state} has ${found.length} townships with those numbers. Say which meridian: ${
        found.map((r) => `${Number(r.PRINMERCD)} (${r.PRINMER}, ${r.PLSSID})`)
          .join("; ")
      }.`,
    );
  }
  return { id: found[0].PLSSID, meridian: found[0].PRINMER };
}

export async function findSections(
  township: string,
  numbers: number[],
  signal: AbortSignal,
): Promise<Map<number, Ring>> {
  const list = numbers.map((n) => `'${String(n).padStart(2, "0")}'`).join(",");
  const rows = await query<{ FRSTDIVNO: string }>(SURVEY, 2, {
    where:
      `PLSSID='${township}' AND FRSTDIVTYP='SN' AND FRSTDIVNO IN (${list})`,
    outFields: "FRSTDIVNO",
  }, signal);
  const found = new Map<number, Ring>();
  for (const row of rows) {
    const ring = outline(row);
    const number = Number(row.properties.FRSTDIVNO);
    const before = found.get(number);
    if (ring && (!before || acresOf(ring) > acresOf(before))) {
      found.set(number, ring);
    }
  }
  const missing = numbers.filter((n) => !found.has(n));
  if (missing.length) {
    throw new Error(
      `The federal survey has no section ${missing.join(", ")} in ${township}.`,
    );
  }
  return found;
}

export type Spot = {
  township: string;
  meridian: string;
  section?: { number: number; ring: Ring };
};

export async function sectionAt(
  [lon, lat]: Point,
  signal: AbortSignal,
): Promise<Spot | null> {
  const here = {
    geometry: `${lon},${lat}`,
    geometryType: "esriGeometryPoint",
    inSR: "4326",
    spatialRel: "esriSpatialRelIntersects",
  };
  const [townships, sections] = await Promise.all([
    query<TownshipRow & { TWNSHPLAB: string; STATEABBR: string }>(SURVEY, 1, {
      ...here,
      outFields: "PLSSID,PRINMER,PRINMERCD,TWNSHPLAB,STATEABBR",
      returnGeometry: "false",
    }, signal),
    query<{ FRSTDIVNO: string; FRSTDIVTYP: string }>(SURVEY, 2, {
      ...here,
      outFields: "FRSTDIVNO,FRSTDIVTYP",
    }, signal),
  ]);
  if (!townships.length) return null;
  const { TWNSHPLAB, STATEABBR, PRINMER } = townships[0].properties;
  const section = sections.find((s) => s.properties.FRSTDIVTYP === "SN");
  const ring = section && outline(section);
  return {
    township: `${TWNSHPLAB}, ${STATEABBR}`,
    meridian: PRINMER,
    section: ring
      ? { number: Number(section.properties.FRSTDIVNO), ring }
      : undefined,
  };
}

export type Place = {
  name: string;
  kind: string;
  county?: string;
  state?: string;
  lat: number;
  lon: number;
  source: "USGS" | "OpenStreetMap" | "Remembered";
  id: string;
};

/** Towns, landforms, streams, crossings, and places that are gone. */
const NAME_LAYERS = [1, 3, 5, 6, 7, 10, 12, 13, 14];

export async function usgsPlaces(
  name: string,
  state: string,
  county: string | undefined,
  signal: AbortSignal,
): Promise<Place[]> {
  const sql = (text: string) => text.toUpperCase().replaceAll("'", "''");
  const where = [
    `UPPER(gaz_name) LIKE '%${sql(name)}%'`,
    `state_alpha='${state}'`,
    ...(county ? [`UPPER(county_name)='${sql(county)}'`] : []),
  ].join(" AND ");
  const layers = await Promise.all(
    NAME_LAYERS.map((layer) =>
      query<Record<string, string | number>>(NAMES, layer, {
        where,
        outFields: "gaz_id,gaz_name,gaz_featureclass,state_alpha,county_name",
      }, signal)
    ),
  );
  return layers.flatMap((rows, i) =>
    rows.flatMap(({ properties: p, geometry }) => {
      if (geometry?.type !== "MultiPoint" || !geometry.coordinates[0]) {
        return [];
      }
      const [lon, lat] = geometry.coordinates[0];
      return [{
        name: String(p.gaz_name),
        kind: `${
          NAME_LAYERS[i] >= 12 ? "Historical " : ""
        }${p.gaz_featureclass}`,
        county: String(p.county_name ?? "") || undefined,
        state: String(p.state_alpha),
        lat,
        lon,
        source: "USGS" as const,
        id: String(p.gaz_id),
      }];
    })
  );
}

export async function osmPlaces(
  text: string,
  limit: number,
  signal: AbortSignal,
): Promise<Place[]> {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({
    q: text,
    format: "jsonv2",
    addressdetails: "1",
    limit: String(limit),
  }).toString();
  const answer: {
    name: string;
    display_name: string;
    type: string;
    lat: string;
    lon: string;
    osm_type: string;
    osm_id: number;
    address?: { county?: string; state?: string };
  }[] = await (await ask(url, signal)).json();
  return answer.map((p) => ({
    name: p.name || p.display_name,
    kind: p.type.replaceAll("_", " "),
    county: p.address?.county,
    state: p.address?.state,
    lat: Number(p.lat),
    lon: Number(p.lon),
    source: "OpenStreetMap",
    id: `${p.osm_type}/${p.osm_id}`,
  }));
}

export const BACKGROUNDS = {
  street: {
    credit: "© OpenStreetMap contributors",
    tile: (z: number, x: number, y: number) =>
      `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  },
  topo: {
    credit: "Map: U.S. Geological Survey",
    tile: (z: number, x: number, y: number) =>
      `${USGS_TILES}/USGSTopo/MapServer/tile/${z}/${y}/${x}`,
  },
  aerial: {
    credit: "Pictures: U.S. Geological Survey",
    tile: (z: number, x: number, y: number) =>
      `${USGS_TILES}/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`,
  },
};
export type Background = keyof typeof BACKGROUNDS;

/** One map square, as text that can sit inside the drawing. */
export async function tile(
  background: Background,
  z: number,
  x: number,
  y: number,
  signal: AbortSignal,
): Promise<string> {
  const response = await ask(
    new URL(BACKGROUNDS[background].tile(z, x, y)),
    signal,
  );
  const type = response.headers.get("content-type")?.split(";")[0] ?? "";
  if (!/^image\/(png|jpeg)$/.test(type)) {
    throw new Error(`The map square came back as ${type || "nothing"}.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return `data:${type};base64,${bytes.toBase64()}`;
}
