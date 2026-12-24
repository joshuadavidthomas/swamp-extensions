import { useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@swamp-club/ui";
import { lifespan } from "../ui/text.ts";
import { type Family, relationOf, search } from "./pedigree.ts";

export function SearchBox(
  { family, onPick }: { family: Family; onPick: (person: string) => void },
) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const found = useMemo(() => search(family, text), [family, text]);
  const showing = open && text.trim() !== "";
  const pick = (person?: string) => {
    if (!person) return;
    setOpen(false);
    input.current?.blur();
    onPick(person);
  };
  return (
    <div
      className="relative w-full sm:w-72"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <InputGroup className="bg-card">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          ref={input}
          role="combobox"
          aria-label="Find a person"
          aria-expanded={showing}
          aria-controls="found-people"
          aria-activedescendant={showing && found[at]
            ? `found-${found[at].id}`
            : undefined}
          autoComplete="off"
          placeholder="Find a name, place or date"
          value={text}
          onFocus={() => setOpen(true)}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
            setText(e.target.value);
            setAt(0);
            setOpen(true);
          }}
          onKeyDown={(e: React.KeyboardEvent) => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
            if (step && found.length > 0) {
              e.preventDefault();
              setOpen(true);
              setAt((at + step + found.length) % found.length);
            } else if (e.key === "Enter") pick(found[at]?.id);
            else if (e.key === "Escape") setOpen(false);
          }}
        />
        {text && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label="Clear the search"
              onClick={() => {
                setText("");
                input.current?.focus();
              }}
            >
              <X />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      {showing && (
        <ul
          id="found-people"
          role="listbox"
          aria-label="People found"
          className="absolute inset-x-0 top-full z-30 mt-1 max-h-[min(24rem,60dvh)] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {found.length === 0 && (
            <li className="px-3 py-2 text-sm text-muted-foreground">
              Nobody found
            </li>
          )}
          {found.map((person, i) => {
            const place = family.whereIs.get(person.id)?.[0];
            return (
              <li
                key={person.id}
                id={`found-${person.id}`}
                role="option"
                aria-selected={i === at}
                className="cursor-pointer rounded-sm px-3 py-2 text-sm aria-selected:bg-accent"
                // Before blur closes the list.
                onPointerDown={(e) => e.preventDefault()}
                onPointerMove={() => setAt(i)}
                onClick={() => pick(person.id)}
              >
                <span className="font-semibold">{person.name}</span>{" "}
                <span className="text-muted-foreground">{lifespan(person)}</span>
                <span className="block text-xs text-muted-foreground">
                  {place ? relationOf(place.number) : "Not in this tree"}
                  {person.born?.place && `, ${person.born.place}`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
