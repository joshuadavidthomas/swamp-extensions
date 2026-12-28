import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { select } from "d3-selection";
import { interpolateZoom } from "d3-interpolate";
import { zoom, zoomIdentity, type ZoomTransform } from "d3-zoom";
import type { LinkTo } from "../routes.ts";
import { STATES } from "../ui/marks.tsx";
import { Card } from "./Card.tsx";
import { CARD, connector, frame, type Layout, type Placed } from "./layout.ts";
import type { Family, Place } from "./pedigree.ts";

const RANGE: [number, number] = [0.08, 2];

export type PedigreeHandle = {
  zoomBy: (factor: number) => void;
  fit: () => void;
  /** Bring a card into the middle, unless it can already be seen. */
  show: (key: string, always?: boolean) => void;
};
/** Where the person left each tree, by its root, for when they come back to it. */
const savedTransforms = new Map<string, ZoomTransform>();

export function Pedigree(
  {
    layout,
    family,
    person,
    dims,
    scansOf,
    covered,
    linkTo,
    onOpen,
    onFold,
    ref,
  }: {
    layout: Layout;
    family: Family;
    person: string | null;
    dims: (place: Place) => boolean;
    scansOf: (person: string) => number;
    /** Pixels of the right edge under the person panel. */
    covered: number;
    onOpen: (person: string) => void;
    linkTo: LinkTo;
    onFold: (key: string, open: boolean) => void;
    ref: React.Ref<PedigreeHandle>;
  },
) {
  // Another root is another tree, and mounts this again.
  const root = family.root.person;
  const box = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<ZoomTransform>(
    () => savedTransforms.get(root) ?? zoomIdentity,
  );
  const behavior = useRef(zoom<HTMLDivElement, unknown>().scaleExtent(RANGE));
  const moving = useRef(0);
  const cards = useRef(new Map<string, Placed>());
  cards.current = new Map(layout.cards.map((c) => [c.place.key, c]));

  // Before the first look below, which moves the tree through it.
  useLayoutEffect(() => {
    const node = select(box.current!);
    behavior.current.on("start", (event) => {
      if (event.sourceEvent) cancelAnimationFrame(moving.current);
    }).on("zoom", (event) => {
      savedTransforms.set(root, event.transform);
      setTransform(event.transform);
    });
    node.call(behavior.current).on("dblclick.zoom", null);
    const from = savedTransforms.get(root);
    if (from) node.call(behavior.current.transform, from);
    return () => {
      cancelAnimationFrame(moving.current);
      node.on(".zoom", null);
    };
  }, [root]);

  const moveTo = useCallback((to: ZoomTransform, smooth = true) => {
    const element = box.current;
    if (!element) return;
    const node = select(element);
    cancelAnimationFrame(moving.current);
    const still = !smooth ||
      matchMedia("(prefers-reduced-motion: reduce)").matches;
    const { clientWidth: w, clientHeight: h } = element;
    if (still || w === 0) {
      node.call(behavior.current.transform, to);
      return;
    }
    const from = savedTransforms.get(root) ?? zoomIdentity;
    const seen = (view: ZoomTransform): [number, number, number] => [
      (w / 2 - view.x) / view.k,
      (h / 2 - view.y) / view.k,
      w / view.k,
    ];
    const between = interpolateZoom(seen(from), seen(to));
    const length = Math.min(700, Math.max(200, between.duration * 0.6));
    const began = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - began) / length);
      const [cx, cy, width] = between(1 - (1 - progress) ** 3);
      const k = w / width;
      node.call(
        behavior.current.transform,
        progress === 1
          ? to
          : zoomIdentity.translate(w / 2 - cx * k, h / 2 - cy * k).scale(k),
      );
      if (progress < 1) moving.current = requestAnimationFrame(step);
    };
    moving.current = requestAnimationFrame(step);
  }, [root]);

  const fit = useCallback((smooth = true) => {
    const element = box.current;
    if (!element || element.clientWidth === 0) return;
    const w = element.clientWidth - covered;
    const h = element.clientHeight;
    const { x, y, k } = frame(layout, w, h, true);
    behavior.current.scaleExtent([Math.min(RANGE[0], k), RANGE[1]]);
    moveTo(zoomIdentity.translate(x, y).scale(k), smooth);
  }, [covered, layout, moveTo]);

  const show = useCallback((key: string, always = false) => {
    const element = box.current;
    const card = cards.current.get(key);
    if (!element || !card) return;
    const current = savedTransforms.get(root) ?? zoomIdentity;
    const w = element.clientWidth - covered;
    const h = element.clientHeight;
    const x = current.applyX(card.x);
    const y = current.applyY(card.y);
    const inside = x >= 0 && y >= 0 && x + CARD.width * current.k <= w &&
      y + CARD.height * current.k <= h;
    if (inside && current.k >= 0.45 && !always) return;
    const k = Math.max(0.8, Math.min(1.1, current.k));
    moveTo(
      zoomIdentity.translate(
        w / 2 - (card.x + CARD.width / 2) * k,
        h / 2 - (card.y + CARD.height / 2) * k,
      ).scale(k),
    );
  }, [covered, moveTo, root]);

  useImperativeHandle(ref, () => ({
    zoomBy: (factor) => {
      const current = savedTransforms.get(root) ?? zoomIdentity;
      const element = box.current!;
      const [min, max] = behavior.current.scaleExtent();
      const k = Math.min(max, Math.max(min, current.k * factor));
      const x = (element.clientWidth - covered) / 2;
      const y = element.clientHeight / 2;
      const [cx, cy] = current.invert([x, y]);
      moveTo(zoomIdentity.translate(x - cx * k, y - cy * k).scale(k));
    },
    fit: () => fit(),
    show,
  }), [covered, fit, moveTo, root, show]);

  // The first look: the start of the tree, large enough to read.
  const looked = useRef(savedTransforms.has(root));
  useLayoutEffect(() => {
    const element = box.current!;
    const first = () => {
      if (looked.current || element.clientWidth === 0) return;
      looked.current = true;
      const h = element.clientHeight;
      const w = element.clientWidth - covered;
      const { x, y, k } = frame(layout, w, h, false);
      moveTo(zoomIdentity.translate(x, y).scale(k), false);
    };
    first();
    const observer = new ResizeObserver(first);
    observer.observe(element);
    return () => observer.disconnect();
  }, [covered, layout, moveTo]);

  const focus = useCallback((key: string) => {
    // The browser scrolls to what has focus, which would fight the panning.
    box.current!.scrollTo(0, 0);
    if (box.current!.querySelector(":focus-visible")) show(key);
  }, [show]);

  return (
    <div
      ref={box}
      role="group"
      aria-label="Family tree. Drag to move, scroll or pinch to zoom"
      className="relative size-full cursor-grab touch-none overflow-hidden select-none active:cursor-grabbing"
    >
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{
          transform:
            `translate(${transform.x}px, ${transform.y}px) scale(${transform.k})`,
        }}
      >
        <svg
          aria-hidden
          className="pointer-events-none absolute overflow-visible"
          width="1"
          height="1"
        >
          {layout.links.map(({ from, to }) => {
            const { color, width, dash } = STATES[to.place.state!];
            return (
              <path
                key={to.place.key}
                d={connector(from, to)}
                fill="none"
                stroke={color}
                strokeWidth={width}
                strokeDasharray={dash}
                strokeLinecap="round"
                opacity={dims(to.place) ? 0.25 : 1}
              />
            );
          })}
        </svg>
        {layout.cards.map((card) => (
          <Card
            key={card.place.key}
            card={card}
            family={family}
            scans={scansOf(card.place.person)}
            selected={card.place.person === person}
            dimmed={dims(card.place)}
            linkTo={linkTo}
            onOpen={onOpen}
            onFold={onFold}
            onFocus={focus}
          />
        ))}
      </div>
    </div>
  );
}
