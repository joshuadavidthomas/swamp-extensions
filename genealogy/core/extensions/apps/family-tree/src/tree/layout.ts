import { hierarchy, tree } from "d3-hierarchy";
import type { Place } from "./pedigree.ts";

export const CARD = { width: 236, height: 88 };
const COLUMN = CARD.width + 64;
const ROW = CARD.height + 18;

export type Side = "parents" | "children";
export type IsOpen = (place: Place, side: Side) => boolean;
export type Fold = { key: string; open: boolean; folded: number };
export type Placed = {
  place: Place;
  x: number;
  y: number;
  parents: Fold | null;
  children: Fold | null;
};
export type Layout = {
  cards: Placed[];
  links: { from: Placed; to: Placed }[];
  left: number;
  top: number;
  width: number;
  height: number;
};

// Only the root has two independent toggles.
export const foldKey = (place: Place, side: Side) =>
  side === "children" && !place.via ? "children" : place.key;

export function initiallyOpen(place: Place, side: Side) {
  return place.generation < (side === "parents" ? 5 : 3);
}

function countBehind(place: Place, side: Side) {
  const queue = [...place[side]];
  for (const next of queue) queue.push(...next[side]);
  return queue.length;
}

/** Two tidy trees share a single root. Folding either side leaves the other still. */
export function layOut(root: Place, isOpen: IsOpen): Layout {
  const byKey = new Map<string, Placed>();
  const links: Layout["links"] = [];
  for (const side of ["parents", "children"] as const) {
    if (side === "children" && !root.children.length) continue;
    const nodes = tree<Place>().nodeSize([ROW, COLUMN])
      .separation((a, b) => a.parent === b.parent ? 1 : 1.15)(
        hierarchy(root, (p) => isOpen(p, side) ? p[side] : []),
      );
    nodes.each((node) => {
      const place = node.data;
      const card = byKey.get(place.key) ?? {
        place,
        x: side === "parents" ? node.y : -node.y,
        y: node.x,
        parents: null,
        children: null,
      };
      if (place[side].length) {
        const open = isOpen(place, side);
        card[side] = {
          key: foldKey(place, side),
          open,
          folded: open ? 0 : countBehind(place, side),
        };
      }
      byKey.set(place.key, card);
      if (node.parent) {
        links.push({ from: byKey.get(node.parent.data.key)!, to: card });
      }
    });
  }

  const cards = [...byKey.values()];
  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  for (const { x, y } of cards) {
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    left = Math.min(left, x);
    right = Math.max(right, x);
  }
  return {
    cards,
    links,
    left,
    top,
    width: right - left + CARD.width,
    height: bottom - top + CARD.height,
  };
}

const MARGIN = 28;

/** Start with a readable pedigree, or the root between both sides on an hourglass. */
export function frame(layout: Layout, w: number, h: number, fit: boolean) {
  const width = Math.max(1, w - MARGIN * 2);
  const height = Math.max(1, h - MARGIN * 2);
  if (fit) {
    const k = Math.min(1, width / layout.width, height / layout.height);
    return {
      k,
      x: (w - layout.width * k) / 2 - layout.left * k,
      y: (h - layout.height * k) / 2 - layout.top * k,
    };
  }
  const readable = Math.min(1, Math.max(0.62, height / layout.height));
  const both = layout.left < 0;
  // On a narrow screen keep the first child and parent in view.
  const across = width / (CARD.width - 2 * layout.left);
  const nearest = width / (CARD.width + 2 * COLUMN);
  const k = both
    ? Math.min(readable, Math.max(Math.min(0.5, nearest), across))
    : readable;
  return {
    k,
    x: both ? (w - CARD.width * k) / 2 : MARGIN,
    y: (h - CARD.height * k) / 2,
  };
}

/** A connector from the middle of one card's edge to the next. */
export function connector(from: Placed, to: Placed): string {
  const left = to.x < from.x;
  const x0 = from.x + (left ? 0 : CARD.width);
  const x1 = to.x + (left ? CARD.width : 0);
  const y0 = from.y + CARD.height / 2;
  const y1 = to.y + CARD.height / 2;
  const middle = (x0 + x1) / 2;
  const bend = Math.min(10, Math.abs(y1 - y0) / 2);
  if (bend < 1) return `M${x0},${y0}H${x1}`;
  const down = y1 > y0 ? 1 : -1;
  const dx = left ? -bend : bend;
  return `M${x0},${y0}H${middle - dx}Q${middle},${y0} ${middle},${
    y0 + down * bend
  }V${y1 - down * bend}Q${middle},${y1} ${middle + dx},${y1}H${x1}`;
}
