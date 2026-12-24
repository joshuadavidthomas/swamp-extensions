import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CircleHelp,
  FoldHorizontal,
  Maximize,
  Minus,
  Plus,
  UnfoldHorizontal,
} from "lucide-react";
import {
  Button,
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@swamp-club/ui";
import type { View } from "../data/view.ts";
import { Legend } from "../ui/marks.tsx";
import { type Filter, FILTERS, passes } from "./filter.ts";
import { layOut } from "./layout.ts";
import { Outline } from "./Outline.tsx";
import { Pedigree, type PedigreeHandle } from "./Pedigree.tsx";
import { type Family, lineBelow, type Place, rootsOf } from "./pedigree.ts";
import type { LinkTo } from "../routes.ts";
import { SearchBox } from "./SearchBox.tsx";

/** Generations shown before anyone unfolds more. */
const FIRST_LOOK = 5;

export type Folds = Map<string, boolean>;

export function TreePage(
  { view, family, outline, person, covered, folds, setFolds, linkTo, onOpen }: {
    view: View;
    family: Family;
    outline: boolean;
    person: string | null;
    covered: number;
    folds: Folds;
    setFolds: React.Dispatch<React.SetStateAction<Folds>>;
    linkTo: LinkTo;
    onOpen: (person: string) => void;
  },
) {
  const canvas = useRef<PedigreeHandle>(null);
  const [filter, setFilter] = useState<Filter>("");
  const [match, setMatch] = useState(-1);

  const isOpen = useCallback(
    (place: Place) =>
      place.parents.length > 0 &&
      (folds.get(place.key) ?? place.generation < FIRST_LOOK),
    [folds],
  );
  const layout = useMemo(() => layOut(family.root, isOpen), [family, isOpen]);

  const [wanted, setWanted] = useState<{ key: string; always: boolean } | null>(
    null,
  );
  const reveal = useCallback((key: string, always = false) => {
    setFolds((was) => {
      const line = lineBelow(family, key).filter((k) => {
        const place = family.places.get(k)!;
        return !(was.get(k) ?? place.generation < FIRST_LOOK);
      });
      if (line.length === 0) return was;
      const next = new Map(was);
      for (const k of line) next.set(k, true);
      return next;
    });
    setWanted({ key, always });
  }, [family, setFolds]);
  // Only once the unfolded branch has been laid out is there a card to go to.
  useEffect(() => {
    if (!wanted || !layout.cards.some((c) => c.place.key === wanted.key)) return;
    canvas.current?.show(wanted.key, wanted.always);
    setWanted(null);
  }, [wanted, layout]);

  // A link to a person, or a click on one elsewhere, brings the tree along.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (person === shown.current) return;
    shown.current = person;
    const places = person ? family.whereIs.get(person) : undefined;
    if (places) reveal(places[0].key);
  }, [person, family, reveal]);

  const waiting = useMemo(
    () => new Set(view.toReview.map((c) => c.claim)),
    [view],
  );
  const matches = useMemo(
    () =>
      filter
        ? [...family.places.values()].filter((p) =>
          passes(family, waiting, filter, p)
        )
        : [],
    [family, waiting, filter],
  );
  const matching = useMemo(() => new Set(matches), [matches]);
  const dims = useCallback(
    (place: Place) => filter !== "" && !matching.has(place),
    [filter, matching],
  );

  const scans = useMemo(() => {
    const files = new Map(view.records.map((r) => [r.record, r.scans.length]));
    const theirs = new Map<string, Set<string>>();
    const add = (id: string | undefined, records: string[]) => {
      if (!id || id.includes("#")) return;
      const who = family.idOf(id);
      const known = theirs.get(who) ?? new Set();
      records.forEach((r) => known.add(r));
      theirs.set(who, known);
    };
    for (const p of view.people) add(p.id, p.records);
    for (const c of view.claims) {
      add(c.subject, [...c.supports, ...c.contradicts]);
      add(c.object, [...c.supports, ...c.contradicts]);
    }
    return new Map(
      [...theirs].map(([id, records]) => [
        id,
        [...records].reduce((n, r) => n + (files.get(r) ?? 0), 0),
      ]),
    );
  }, [view, family]);
  const roots = useMemo(() => rootsOf(view), [view]);
  const scansOf = useCallback((id: string) => scans.get(id) ?? 0, [scans]);
  const onFold = useCallback((key: string) => {
    const place = family.places.get(key)!;
    setFolds((was) =>
      new Map(was).set(key, !(was.get(key) ?? place.generation < FIRST_LOOK))
    );
  }, [family, setFolds]);

  const foldAll = (open: boolean) =>
    setFolds(
      open
        ? new Map([...family.places.keys()].map((key) => [key, true]))
        : new Map(),
    );

  return (
    <div className="flex size-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b bg-background px-3 py-2">
        <SearchBox family={family} onPick={onOpen} />
        <NativeSelect
          aria-label="Pick out people"
          value={filter}
          onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
            setFilter(e.target.value as Filter);
            setMatch(-1);
          }}
        >
          <NativeSelectOption value="">Everyone</NativeSelectOption>
          {FILTERS.map(({ group, options }) => (
            <NativeSelectOptGroup key={group} label={group}>
              {options.map(([value, label]) => (
                <NativeSelectOption key={value} value={value}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
          ))}
        </NativeSelect>
        {filter && (
          <Button
            variant="outline"
            size="sm"
            disabled={matches.length === 0}
            onClick={() => {
              const next = (match + 1) % matches.length;
              setMatch(next);
              if (outline) onOpen(matches[next].person);
              reveal(matches[next].key, true);
            }}
          >
            {matches.length === 0
              ? "Nobody"
              : match < 0
              ? `Go to the first of ${matches.length}`
              : `${match + 1} of ${matches.length}, next`}
          </Button>
        )}
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => foldAll(true)}
            aria-label="Unfold all"
            title="Unfold everyone"
          >
            <UnfoldHorizontal aria-hidden />
            <span className="hidden lg:inline">Unfold all</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => foldAll(false)}
            aria-label={`Fold all but ${FIRST_LOOK} generations`}
            title={`Fold after generation ${FIRST_LOOK}`}
          >
            <FoldHorizontal aria-hidden />
            <span className="hidden lg:inline">Fold</span>
          </Button>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" aria-label="Key to the marks">
                <CircleHelp aria-hidden />
                <span className="hidden lg:inline">Key</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="max-h-[70dvh] w-80 max-w-[calc(100vw-1.5rem)] overflow-auto"
            >
              <Legend />
            </PopoverContent>
          </Popover>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {outline
          ? (
            <Outline
              family={family}
              roots={roots}
              person={person}
              isOpen={isOpen}
              dims={dims}
              linkTo={linkTo}
              onFold={onFold}
            />
          )
          : (
            <>
              <Pedigree
                ref={canvas}
                layout={layout}
                family={family}
                person={person}
                dims={dims}
                scansOf={scansOf}
                covered={covered}
                onOpen={onOpen}
                onFold={onFold}
              />
              <div className="absolute bottom-3 left-3 flex flex-col gap-1 rounded-md border bg-popover p-1 shadow-sm">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Zoom in"
                  onClick={() => canvas.current?.zoomBy(1.35)}
                >
                  <Plus />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Zoom out"
                  onClick={() => canvas.current?.zoomBy(1 / 1.35)}
                >
                  <Minus />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Fit the whole tree"
                  onClick={() => canvas.current?.fit()}
                >
                  <Maximize />
                </Button>
              </div>
            </>
          )}
      </div>
    </div>
  );
}
