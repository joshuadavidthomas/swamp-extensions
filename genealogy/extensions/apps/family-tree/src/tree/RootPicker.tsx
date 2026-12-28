import { Undo2 } from "lucide-react";
import {
  Button,
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "@swamp-club/ui";
import { type Family, nameOf } from "./pedigree.ts";

/** Whose tree is showing. Gone when there is only one to show. */
export function RootPicker(
  { family, roots, onPick }: {
    family: Family;
    roots: string[];
    onPick: (root: string) => void;
  },
) {
  const root = family.root.person;
  const listed = roots.includes(root);
  if (listed && roots.length === 1) return null;
  const options = roots.map((id) => (
    <NativeSelectOption key={id} value={id}>
      {nameOf(family, id)}
    </NativeSelectOption>
  ));
  return (
    <div className="order-last flex basis-full items-center gap-2 px-1 xl:order-none xl:min-w-0 xl:basis-auto">
      <label
        htmlFor="tree-for"
        className="shrink-0 text-sm text-muted-foreground"
      >
        Tree for:
      </label>
      <NativeSelect
        id="tree-for"
        className="max-w-72 min-w-0 truncate"
        value={root}
        onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
          onPick(e.target.value)}
      >
        {listed ? options : (
          <>
            <NativeSelectOption value={root}>
              {nameOf(family, root)}
            </NativeSelectOption>
            <NativeSelectOptGroup label="Go back to">
              {options}
            </NativeSelectOptGroup>
          </>
        )}
      </NativeSelect>
      {!listed && (
        <Button
          variant="outline"
          size="sm"
          className="min-w-0 shrink"
          aria-label={`Back to ${nameOf(family, roots[0])}`}
          onClick={() => onPick(roots[0])}
        >
          <Undo2 aria-hidden />
          <span className="truncate">
            Back
            <span className="hidden sm:inline">
              {" "}to {nameOf(family, roots[0])}
            </span>
          </span>
        </Button>
      )}
    </div>
  );
}
