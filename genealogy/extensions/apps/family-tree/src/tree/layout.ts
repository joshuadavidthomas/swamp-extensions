import { hierarchy, tree } from "d3-hierarchy";
import type { Place } from "./pedigree.ts";

export const CARD = { width: 236, height: 88 };
const COLUMN = CARD.width + 64;
const ROW = CARD.height + 18;

export type Placed = {
  place: Place;
  x: number;
  y: number;
  open: boolean;
  /** People who come back when this is opened. */
  folded: number;
};
export type Layout = {
  cards: Placed[];
  links: { from: Placed; to: Placed }[];
  left: number;
  top: number;
  width: number;
  height: number;
};

const countAbove = (place: Place): number =>
  place.parents.reduce((n, p) => n + 1 + countAbove(p), 0);

/** The start on the left, parents to the right, fathers above mothers. */
export function layOut(root: Place, isOpen: (place: Place) => boolean): Layout {
  const nodes = tree<Place>().nodeSize([ROW, COLUMN])
    .separation((a, b) => a.parent === b.parent ? 1 : 1.15)(
      hierarchy(root, (p) => isOpen(p) ? p.parents : []),
    );
  const byKey = new Map<string, Placed>();
  nodes.each((node) => {
    const open = isOpen(node.data);
    byKey.set(node.data.key, {
      place: node.data,
      x: node.y,
      y: node.x,
      open,
      folded: open ? 0 : countAbove(node.data),
    });
  });
  const cards = [...byKey.values()];
  const links = nodes.links().map(({ source, target }) => ({
    from: byKey.get(source.data.key)!,
    to: byKey.get(target.data.key)!,
  }));
  let [top, bottom, right] = [0, 0, 0];
  for (const { x, y } of cards) {
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    right = Math.max(right, x);
  }
  return {
    cards,
    links,
    left: 0,
    top,
    width: right + CARD.width,
    height: bottom - top + CARD.height,
  };
}

/** A connector from the middle of one card's edge to the next. */
export function connector(from: Placed, to: Placed): string {
  const [x0, y0] = [from.x + CARD.width, from.y + CARD.height / 2];
  const [x1, y1] = [to.x, to.y + CARD.height / 2];
  const middle = (x0 + x1) / 2;
  const bend = Math.min(10, Math.abs(y1 - y0) / 2);
  if (bend < 1) return `M${x0},${y0}H${x1}`;
  const down = y1 > y0 ? 1 : -1;
  return `M${x0},${y0}H${middle - bend}Q${middle},${y0} ${middle},${
    y0 + down * bend
  }V${y1 - down * bend}Q${middle},${y1} ${middle + bend},${y1}H${x1}`;
}
