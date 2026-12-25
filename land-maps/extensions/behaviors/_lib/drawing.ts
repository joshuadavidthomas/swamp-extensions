// SPDX-License-Identifier: MIT
/** Draws land over a background map, as one SVG file with nothing outside it. @module */
import { centerOf, type Point, type Ring } from "./geometry.ts";

const TILE = 256;
const MAX_ZOOM = 16;
/** The most map a drawing asks for, in the background's own pixels. */
const MAX_SIDE = 1000;
const MARGIN = 0.18;
/** Paper width. Every size below is on this scale. */
const WIDTH = 1200;
const COLORS = [
  "#c0392b",
  "#1f618d",
  "#1e8449",
  "#7d3c98",
  "#b9770e",
  "#34495e",
];

export type Land = {
  label: string;
  /** Said beside the name under the map. */
  detail: string;
  rings: Ring[];
};
export type Mark = { label: string; at: Point };
export type Line = { label: string; ring: Ring };
export type View = {
  zoom: number;
  left: number;
  top: number;
  width: number;
  height: number;
};

const pixel = ([lon, lat]: Point, zoom: number): [number, number] => {
  const size = TILE * 2 ** zoom;
  const north = Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI;
  return [(lon + 180) / 360 * size, (1 - north) / 2 * size];
};

/** The closest look that keeps every point in, with room around it. */
export function viewOf(points: Point[]): View {
  if (!points.length) throw new Error("There is nothing to draw.");
  for (let zoom = MAX_ZOOM;; zoom--) {
    const at = points.map((p) => pixel(p, zoom));
    const xs = at.map(([x]) => x), ys = at.map(([, y]) => y);
    const [west, east] = [Math.min(...xs), Math.max(...xs)];
    const [north, south] = [Math.min(...ys), Math.max(...ys)];
    // At least a few hundred pixels, so one point still shows its surroundings.
    const side = Math.max(east - west, south - north, 320);
    const width = Math.max(east - west, side * 0.8) + side * MARGIN * 2;
    const height = Math.max(south - north, side * 0.6) + side * MARGIN * 2;
    if (zoom > 0 && Math.max(width, height) > MAX_SIDE) continue;
    return {
      zoom,
      left: (west + east - width) / 2,
      top: (north + south - height) / 2,
      width,
      height,
    };
  }
}

export function tilesOf(view: View) {
  const list: { x: number; y: number }[] = [];
  const last = (from: number, size: number) => Math.ceil((from + size) / TILE);
  for (
    let y = Math.floor(view.top / TILE);
    y < last(view.top, view.height);
    y++
  ) {
    for (
      let x = Math.floor(view.left / TILE);
      x < last(view.left, view.width);
      x++
    ) list.push({ x, y });
  }
  return list;
}

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const short = (n: number) => String(Math.round(n * 10) / 10);

export function drawSvg(options: {
  title: string;
  view: View;
  tiles: { x: number; y: number; href: string }[];
  lands: Land[];
  lines: Line[];
  marks: Mark[];
  credit: string;
}): string {
  const { title, view, tiles, lands, lines, marks, credit } = options;
  const scale = WIDTH / view.width;
  const mapHeight = view.height * scale;
  const at = (p: Point): [number, number] => {
    const [x, y] = pixel(p, view.zoom);
    return [(x - view.left) * scale, (y - view.top) * scale];
  };
  const points = (ring: Ring) =>
    ring.map((p) => at(p).map(short).join(",")).join(" ");
  const words = (
    [x, y]: [number, number],
    text: string,
    color: string,
    size: number,
    anchor = "middle",
  ) =>
    `<text x="${short(x)}" y="${
      short(y)
    }" font-size="${size}" fill="${color}" text-anchor="${anchor}" class="over">${
      escape(text)
    }</text>`;
  const color = (i: number) => COLORS[i % COLORS.length];
  const square = TILE * scale;

  const top = 64;
  const legend = top + mapHeight + 20;
  const height = Math.ceil(legend + lands.length * 32 + 34);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" font-family="Helvetica, Arial, sans-serif">`,
    `<title>${escape(title)}</title>`,
    `<style>.over{paint-order:stroke;stroke:#fff;stroke-width:5px;stroke-linejoin:round;font-weight:bold}</style>`,
    `<rect width="${WIDTH}" height="${height}" fill="#fff"/>`,
    `<text x="24" y="42" font-size="28" font-weight="bold" fill="#222">${
      escape(title)
    }</text>`,
    `<svg y="${top}" width="${WIDTH}" height="${short(mapHeight)}">`,
    ...tiles.map(({ x, y, href }) =>
      `<image x="${short((x * TILE - view.left) * scale)}" y="${
        short((y * TILE - view.top) * scale)
      }" width="${short(square + 0.5)}" height="${
        short(square + 0.5)
      }" href="${href}"/>`
    ),
    ...lines.map(({ ring }) =>
      `<polygon points="${
        points(ring)
      }" fill="none" stroke="#26364a" stroke-width="2.5" stroke-dasharray="12 7"/>`
    ),
    ...lands.flatMap(({ rings }, i) =>
      rings.map((ring) =>
        `<polygon points="${points(ring)}" fill="${
          color(i)
        }" fill-opacity="0.28" stroke="${
          color(i)
        }" stroke-width="4" stroke-linejoin="round"/>`
      )
    ),
    ...lines.map(({ label, ring }) => {
      const corners = ring.map(at);
      // Inside the corner nearest the top left.
      const [x, y] = corners.reduce((a, b) =>
        b[0] + b[1] < a[0] + a[1] ? b : a
      );
      return words([x + 12, y + 28], label, "#26364a", 20, "start");
    }),
    ...marks.map(({ label, at: place }) => {
      const [x, y] = at(place);
      return `<circle cx="${short(x)}" cy="${
        short(y)
      }" r="7" fill="#111" stroke="#fff" stroke-width="2"/>` +
        words([x, y - 14], label, "#111", 20);
    }),
    ...lands.map(({ label, rings }, i) =>
      words(at(centerOf(rings[0])), label, color(i), 22)
    ),
    `</svg>`,
    ...lands.map(({ label, detail }, i) =>
      `<rect x="24" y="${
        short(legend + i * 32)
      }" width="22" height="22" fill="${
        color(i)
      }" fill-opacity="0.45" stroke="${color(i)}" stroke-width="2"/>` +
      `<text x="58" y="${
        short(legend + i * 32 + 18)
      }" font-size="20" fill="#222">${
        escape(detail ? `${label}: ${detail}` : label)
      }</text>`
    ),
    `<text x="24" y="${height - 14}" font-size="15" fill="#555">${
      escape(credit)
    }</text>`,
    `</svg>`,
  ].join("\n") + "\n";
}
