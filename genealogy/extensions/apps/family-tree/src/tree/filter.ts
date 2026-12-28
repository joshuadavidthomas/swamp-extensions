import type { Rank } from "../data/view.ts";
import type { Family, LinkState, Place } from "./pedigree.ts";

export type Filter = "" | LinkState | `end:${Rank}` | "end" | "waiting";

export const FILTERS: { group: string; options: [Filter, string][] }[] = [
  {
    group: "Links",
    options: [
      ["owner", "Approved by the owner"],
      ["judges", "Let in by the judges"],
      ["probable", "Probable"],
      ["draft", "Draft"],
      ["waiting", "Waiting for review"],
    ],
  },
  {
    group: "Dead ends",
    options: [
      ["end", "Every dead end"],
      ["end:hot", "Hot"],
      ["end:warm", "Warm"],
      ["end:needs_owner", "Needs the owner"],
      ["end:cold", "Cold"],
    ],
  },
];

export function passes(
  family: Family,
  waiting: Set<string>,
  filter: Filter,
  place: Place,
): boolean {
  if (!filter) return true;
  if (filter === "waiting") return !!place.via && waiting.has(place.via.claim);
  if (filter.startsWith("end")) {
    const end = family.deadEnds.get(place.person);
    return !!end && (filter === "end" || filter === `end:${end.rank}`);
  }
  return place.state === filter;
}
