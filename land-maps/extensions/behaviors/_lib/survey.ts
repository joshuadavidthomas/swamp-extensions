// SPDX-License-Identifier: MIT
/** Follows a deed's sides around the land. @module */
import {
  type Corners,
  feetBetween,
  plane,
  type Point,
  type Ring,
  within,
} from "./geometry.ts";
import type { Call, Corner, Part } from "./words.ts";

export type Side = {
  text: string;
  bearing?: number;
  feet: number;
  /** How far the measured end is from the known place the deed names. */
  missedFeet?: number;
};

export type Walk = {
  ring: Ring;
  sides: Side[];
  /** From the end of the last side back to the start. */
  gapFeet: number;
};

export type Sections = Map<number, Corners>;

function corners(sections: Sections, number: number): Corners {
  const found = sections.get(number);
  if (!found) throw new Error(`Section ${number} was not looked up.`);
  return found;
}

export const cornerPoint = (sections: Sections, c: Corner): Point =>
  within(corners(sections, c.section), c.east, c.south);

export function ringOf(sections: Sections, { section, box }: Part): Ring {
  const of = corners(sections, section);
  return [
    within(of, box.west, box.north),
    within(of, box.east, box.north),
    within(of, box.east, box.south),
    within(of, box.west, box.south),
  ];
}

/**
 * Where a side runs to a place we know, the place wins over the measurement, as
 * it does for a surveyor. `turn` corrects old compass bearings, clockwise.
 */
export function walk(
  start: Point,
  calls: Call[],
  sections: Sections,
  turn = 0,
): Walk {
  const { toFeet, toPoint } = plane(start);
  const ring: Ring = [start];
  const sides: Side[] = [];
  for (const { text, bearing, feet, to } of calls) {
    const from = ring[ring.length - 1];
    let measured: Point | undefined;
    if (bearing !== undefined && feet !== undefined) {
      const angle = (bearing + turn) * Math.PI / 180;
      const [east, north] = toFeet(from);
      measured = toPoint([
        east + feet * Math.sin(angle),
        north + feet * Math.cos(angle),
      ]);
    }
    const known = to === "start"
      ? start
      : to
      ? cornerPoint(sections, to)
      : undefined;
    const end = known ?? measured;
    if (!end) throw new Error(`Can't tell where "${text}" ends.`);
    sides.push({
      text,
      bearing,
      feet: Math.round(feetBetween(from, end)),
      missedFeet: known && measured
        ? Math.round(feetBetween(known, measured))
        : undefined,
    });
    ring.push(end);
  }
  const gapFeet = Math.round(feetBetween(ring[ring.length - 1], start));
  if (gapFeet < 1) ring.pop();
  if (ring.length < 3) {
    throw new Error(
      "These sides don't go around any land. Give at least two and a way back.",
    );
  }
  return { ring, sides, gapFeet };
}
