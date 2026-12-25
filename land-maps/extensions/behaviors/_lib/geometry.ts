// SPDX-License-Identifier: MIT
/** Flat geometry on a small patch of ground, in feet. @module */

/** Longitude, then latitude, as GeoJSON has them. */
export type Point = [lon: number, lat: number];
/** Feet east, then feet north. */
export type Feet = [east: number, north: number];
/** Corners in order, without repeating the first at the end. */
export type Ring = Point[];

const FEET_PER_METER = 3.280839895;
const SQUARE_FEET_PER_ACRE = 43_560;

/** Changes points near an origin to feet and back. Good for a few miles. */
export function plane([lon0, lat0]: Point) {
  const a = lat0 * Math.PI / 180;
  const perLat = FEET_PER_METER *
    (111_132.954 - 559.822 * Math.cos(2 * a) + 1.175 * Math.cos(4 * a));
  const perLon = FEET_PER_METER *
    (111_412.84 * Math.cos(a) - 93.5 * Math.cos(3 * a) +
      0.118 * Math.cos(5 * a));
  return {
    toFeet: (
      [lon, lat]: Point,
    ): Feet => [(lon - lon0) * perLon, (lat - lat0) * perLat],
    toPoint: (
      [east, north]: Feet,
    ): Point => [lon0 + east / perLon, lat0 + north / perLat],
  };
}

function signedArea(ring: Feet[]): number {
  return ring.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = ring[(i + 1) % ring.length];
    return sum + x * nextY - nextX * y;
  }, 0) / 2;
}

export function acresOf(ring: Ring): number {
  const { toFeet } = plane(ring[0]);
  return Math.abs(signedArea(ring.map(toFeet))) / SQUARE_FEET_PER_ACRE;
}

export function centerOf(ring: Ring): Point {
  const { toFeet, toPoint } = plane(ring[0]);
  const feet = ring.map(toFeet);
  const area = signedArea(feet);
  if (Math.abs(area) < 1) return ring[0];
  let east = 0, north = 0;
  feet.forEach(([x, y], i) => {
    const [nextX, nextY] = feet[(i + 1) % feet.length];
    const cross = x * nextY - nextX * y;
    east += (x + nextX) * cross;
    north += (y + nextY) * cross;
  });
  return toPoint([east / (6 * area), north / (6 * area)]);
}

export function feetBetween(a: Point, b: Point): number {
  return Math.hypot(...plane(a).toFeet(b));
}

/** Along the globe, so it holds at any distance. */
export function feetApart([lonA, latA]: Point, [lonB, latB]: Point): number {
  const turn = Math.PI / 180;
  const half = Math.sin((latB - latA) * turn / 2) ** 2 +
    Math.cos(latA * turn) * Math.cos(latB * turn) *
      Math.sin((lonB - lonA) * turn / 2) ** 2;
  return 2 * 6_371_008.8 * FEET_PER_METER * Math.asin(Math.sqrt(half));
}

/** True when two sides that are not neighbors cross. */
export function crossesItself(ring: Ring): boolean {
  const feet = ring.map(plane(ring[0]).toFeet);
  const side = ([ax, ay]: Feet, [bx, by]: Feet, [cx, cy]: Feet) =>
    Math.sign((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
  const n = feet.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const [a, b, c, d] = [feet[i], feet[i + 1], feet[j], feet[(j + 1) % n]];
      if (
        side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0
      ) return true;
    }
  }
  return false;
}

export type Corners = { nw: Point; ne: Point; sw: Point; se: Point };

/** The four corners of a section, whose outline also has points between them. */
export function cornersOf(ring: Ring): Corners {
  const { toFeet } = plane(ring[0]);
  const farthest = (east: number, north: number) => {
    const reach = (p: Point) => {
      const [x, y] = toFeet(p);
      return x * east + y * north;
    };
    return ring.reduce((best, p) => reach(p) > reach(best) ? p : best);
  };
  return {
    nw: farthest(-1, 1),
    ne: farthest(1, 1),
    sw: farthest(-1, -1),
    se: farthest(1, -1),
  };
}

/** A point in a section, by its share of the way east and south. */
export function within(
  { nw, ne, sw, se }: Corners,
  east: number,
  south: number,
): Point {
  const at = (i: 0 | 1) =>
    (1 - south) * ((1 - east) * nw[i] + east * ne[i]) +
    south * ((1 - east) * sw[i] + east * se[i]);
  return [at(0), at(1)];
}
