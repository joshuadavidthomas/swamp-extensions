import { memo } from "react";
import { ChevronLeft, ChevronRight, ScanText } from "lucide-react";
import { cn } from "@swamp-club/ui";
import { DeadEndMark, StateMark, STATES } from "../ui/marks.tsx";
import { count, lifespan } from "../ui/text.ts";
import type { LinkTo } from "../routes.ts";
import { TreeLink } from "./TreeLink.tsx";
import { CARD, type Placed } from "./layout.ts";
import { type Family, nameOf, relationAt } from "./pedigree.ts";

type Props = {
  card: Placed;
  family: Family;
  scans: number;
  selected: boolean;
  dimmed: boolean;
  onOpen: (person: string) => void;
  linkTo: LinkTo;
  onFold: (key: string, open: boolean) => void;
  onFocus: (key: string) => void;
};

export const Card = memo(function Card(
  { card, family, scans, selected, dimmed, linkTo, onOpen, onFold, onFocus }:
    Props,
) {
  const { place, x, y } = card;
  const person = family.people.get(place.person);
  const name = nameOf(family, place.person);
  const canJump = person && place.person !== family.root.person;
  const look = place.state && STATES[place.state];
  const deadEnd = family.deadEnds.get(place.person);
  const loose = place.via && !place.settled &&
    (place.state === "owner" || place.state === "judges");
  return (
    <div
      className={cn(
        "group absolute rounded-md bg-card text-card-foreground transition-opacity",
        selected && "ring-3 ring-ring",
        dimmed && "opacity-25",
      )}
      style={{
        left: x,
        top: y,
        width: CARD.width,
        height: CARD.height,
        border: `1.5px ${look?.border ?? "solid"} ${
          look?.color ?? "var(--border)"
        }`,
      }}
    >
      <button
        type="button"
        onClick={() => onOpen(place.person)}
        onFocus={() => onFocus(place.key)}
        className="flex size-full cursor-pointer flex-col gap-0.5 rounded-md px-3 py-2 text-left focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
      >
        <span
          className={cn("flex w-full items-center gap-2", canJump && "pr-7")}
        >
          <span className="truncate text-sm leading-snug font-semibold">
            {name}
          </span>
          {scans > 0 && (
            <span
              className="ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
              title={count(scans, "scan")}
            >
              <ScanText aria-hidden className="size-3.5" />
              <span className="sr-only">Scans:</span>
              {scans}
            </span>
          )}
        </span>
        <span
          className={cn(
            "w-full truncate text-xs text-muted-foreground",
            card.children && "pl-1.5",
            card.parents && "pr-1.5",
          )}
        >
          {person ? lifespan(person) : "No profile"}
        </span>
        <span className="mt-auto flex w-full items-center gap-2">
          {place.via
            ? (
              <StateMark
                claim={place.via}
                className="min-w-0 [&>span]:truncate"
              />
            )
            : (
              <span className="text-xs font-semibold text-muted-foreground">
                {relationAt(place)}
              </span>
            )}
          {deadEnd && (
            <DeadEndMark deadEnd={deadEnd} short className="ml-auto shrink-0" />
          )}
        </span>
        <span className="sr-only">
          {place.via && `${relationAt(place)}. `}
          {deadEnd && "Dead end. "}
          {loose && "A link nearer the start isn't settled. "}
          {place.candidates > 1 && `One of ${place.candidates} candidates.`}
        </span>
      </button>
      {(place.candidates > 1 || loose) && (
        <span className="pointer-events-none absolute -top-2.5 left-2 rounded-full border border-input bg-popover px-2 text-[0.6875rem] leading-4 text-foreground">
          {place.candidates > 1
            ? `One of ${place.candidates} candidates`
            : "Link nearer the start isn't settled"}
        </span>
      )}
      {canJump && (
        <TreeLink
          to={linkTo({ root: place.person })}
          name={name}
          onFocus={() => onFocus(place.key)}
          className="absolute top-0.5 right-2 opacity-60 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
        />
      )}
      {(["parents", "children"] as const).map((side) => {
        const fold = card[side];
        if (!fold) return null;
        const { key, open, folded } = fold;
        const left = side === "children";
        const pointsRight = side === "children" ? open : !open;
        const Arrow = pointsRight ? ChevronRight : ChevronLeft;
        return (
          <button
            key={side}
            type="button"
            aria-expanded={open}
            aria-label={open
              ? `Fold the ${side} of ${name}`
              : `Show the ${side} of ${name} (${
                count(folded, "person", "people")
              })`}
            onClick={() => onFold(key, !open)}
            onFocus={() => onFocus(place.key)}
            className={cn(
              "absolute top-1/2 z-10 flex h-7 min-w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-input bg-popover px-1 text-xs font-semibold tabular-nums hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none",
              left
                ? "right-full -mr-3.5 flex-row-reverse"
                : "left-full -ml-3.5",
              "after:absolute after:-inset-1",
            )}
          >
            {!open && folded}
            <Arrow aria-hidden className={open ? "size-4" : "size-3.5"} />
          </button>
        );
      })}
    </div>
  );
});
