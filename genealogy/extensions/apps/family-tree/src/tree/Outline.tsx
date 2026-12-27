import { useEffect, useMemo, useRef } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { cn } from "@swamp-club/ui";
import { foldKey, type IsOpen } from "./layout.ts";
import type { LinkTo } from "../routes.ts";
import { DeadEndMark, StateMark } from "../ui/marks.tsx";
import { count, lifespan } from "../ui/text.ts";
import {
  type Family,
  nameOf,
  type Place,
  relationAt,
  unlinked,
} from "./pedigree.ts";

type Shared = {
  family: Family;
  person: string | null;
  isOpen: IsOpen;
  dims: (place: Place) => boolean;
  linkTo: LinkTo;
  onFold: (key: string, open: boolean) => void;
};

function PersonLink(
  { family, person, current, linkTo }: {
    family: Family;
    person: string;
    current: boolean;
    linkTo: LinkTo;
  },
) {
  const link = useAppLink(linkTo({ page: "outline", person }));
  return (
    <a
      {...link}
      aria-current={current || undefined}
      className="font-semibold underline-offset-4 hover:underline"
    >
      {nameOf(family, person)}
    </a>
  );
}

function Branch({ place, ...shared }: Shared & { place: Place }) {
  const { family, person, isOpen, dims, linkTo, onFold } = shared;
  const side = place.number === null ? "children" : "parents";
  const open = isOpen(place, side);
  const known = family.people.get(place.person);
  const deadEnd = family.deadEnds.get(place.person);
  const current = place.person === person;
  return (
    <li>
      <div
        data-current={current || undefined}
        className={cn(
          "flex items-start gap-1 rounded-md px-1 py-1.5",
          current && "bg-accent ring-2 ring-ring",
          dims(place) && "opacity-30",
        )}
      >
        {place[side].length > 0
          ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${open ? "Fold" : "Show"} the ${side} of ${
                nameOf(family, place.person)
              }`}
              onClick={() => onFold(foldKey(place, side), !open)}
              className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-accent"
            >
              {open
                ? <ChevronDown aria-hidden className="size-4" />
                : <ChevronRight aria-hidden className="size-4" />}
            </button>
          )
          : <span className="size-6 shrink-0" />}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
          <PersonLink
            family={family}
            person={place.person}
            current={current}
            linkTo={linkTo}
          />
          <span className="text-muted-foreground">
            {known ? lifespan(known) : "No profile"}
          </span>
          <span className="text-xs text-muted-foreground">
            {relationAt(place)}
          </span>
          {place.via && <StateMark claim={place.via} />}
          {place.candidates > 1 && (
            <span className="text-xs">
              One of {place.candidates} candidates
            </span>
          )}
          {deadEnd && <DeadEndMark deadEnd={deadEnd} />}
        </div>
      </div>
      {open && (
        <ul className="ml-4 border-l pl-2 sm:ml-4 sm:pl-3">
          {place[side].map((relative) => (
            <Branch key={relative.key} place={relative} {...shared} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function Outline(
  { roots, ...shared }: Shared & { roots: string[] },
) {
  const { family, person, linkTo } = shared;
  const childrenOpen = shared.isOpen(family.root, "children");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!person) return;
    box.current?.querySelector("[data-current]")
      ?.scrollIntoView({ block: "nearest" });
  }, [person, shared.isOpen]);
  const rest = useMemo(
    () => unlinked(family, [family.root.person, ...roots]),
    [family, roots],
  );
  return (
    <div ref={box} className="size-full overflow-auto p-3 pb-10">
      <ul>
        <Branch place={family.root} {...shared} />
      </ul>
      {family.root.children.length > 0 && (
        <section className="mt-3">
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-sm font-semibold hover:bg-accent"
            aria-expanded={childrenOpen}
            onClick={() =>
              shared.onFold(foldKey(family.root, "children"), !childrenOpen)}
          >
            {childrenOpen
              ? <ChevronDown aria-hidden className="size-4" />
              : <ChevronRight aria-hidden className="size-4" />}
            Descendants of {nameOf(family, family.root.person)}
          </button>
          {childrenOpen && (
            <ul className="ml-4 border-l pl-2">
              {family.root.children.map((child) => (
                <Branch key={child.key} place={child} {...shared} />
              ))}
            </ul>
          )}
        </section>
      )}
      {rest.length > 0 && (
        <section className="mt-6 max-w-3xl">
          <h2 className="mb-2 text-sm font-semibold">
            {count(rest.length, "person", "people")}{" "}
            on file, not linked to any tree
          </h2>
          <ul className="grid gap-1 text-sm sm:grid-cols-2">
            {rest.map((p) => (
              <li key={p.id}>
                <PersonLink
                  family={family}
                  person={p.id}
                  current={p.id === person}
                  linkTo={linkTo}
                />{" "}
                <span className="text-muted-foreground">{lifespan(p)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
