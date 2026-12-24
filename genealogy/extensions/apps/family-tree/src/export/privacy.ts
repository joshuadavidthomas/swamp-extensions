import type { Event, Profile } from "../data/stored.ts";

/** Nobody has lived much longer than this. */
const LONGEST_LIFE = 110;
export type Why = "living" | "private" | "unclear";

const years = (date = "") =>
  [...date.matchAll(/(?<!\d)(1[0-9]{3}|20[0-9]{2})(?!\d)/g)].map((m) =>
    Number(m[0])
  );

/** Flags can be left at their default, so the dates have to agree with them. */
function surelyDead(events: Event[], now: Date): boolean {
  const of = (...types: string[]) =>
    events.filter((e) => types.includes(e.type.toLowerCase().trim()));
  if (of("death", "burial").some((e) => e.date || e.place)) return true;
  const long = now.getFullYear() - LONGEST_LIFE;
  const born = of("birth", "baptism").flatMap((e) => years(e.date));
  if (born.length > 0) return Math.max(...born) < long;
  // The latest year in a date such as "between 1840 and 1950" is what counts.
  return events.some((e) => {
    const found = years(e.date);
    return found.length > 0 && Math.max(...found) < long;
  });
}

/**
 * Why someone stays out of the public version, or null if they may be in it.
 * `profiles` are all the ones they are on file under. Anything missing or odd
 * counts against them.
 */
export function whyHidden(
  profiles: (Profile | null | undefined)[],
  now: Date,
): Why | null {
  if (profiles.some((p) => p?.living === true)) return "living";
  if (profiles.some((p) => p?.visibility === "private")) return "private";
  const clear = profiles.length > 0 && profiles.every((p) =>
    p && p.living === false && p.visibility === "shareable"
  );
  if (!clear) return "unclear";
  return surelyDead(profiles.flatMap((p) => p!.events ?? []), now)
    ? null
    : "unclear";
}

const words = (text: string) =>
  text.normalize("NFKD").replace(/[\u0300-\u036f'’]/g, "").toLowerCase()
    .match(/\p{L}+/gu) ?? [];
const NOT_NAMES = new Set(
  "mr mrs miss ms dr rev col capt jr sr ii iii iv the of unknown wife husband widow son daughter child mother father".split(" "),
);
/** How far apart a first name and surname may be: "Ann B. C. Example". */
const APART = 4;

export type Hidden = { names: string[]; why: Why };

/**
 * Tells whether a text gives away someone left out. A first name on its own is
 * enough for the living, since stories call people by it.
 */
export function revealer(hidden: Hidden[]): (text: string) => boolean {
  const pairs = new Set<string>();
  const alone = new Set<string>();
  for (const { names, why } of hidden) {
    for (const name of names) {
      const parts = words(name.replace(/\([^)]*\)/g, " "))
        .filter((w) => !NOT_NAMES.has(w));
      if (parts.length === 0) continue;
      const last = parts.at(-1)!;
      if (parts.length === 1) alone.add(last);
      else for (const first of parts.slice(0, -1)) pairs.add(`${first} ${last}`);
      if (why !== "private") alone.add(parts[0]);
    }
  }
  return (text) => {
    let decoded = text;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      // Not a link. Read it as it is.
    }
    const said = words(decoded);
    const joined = said.join("");
    for (const pair of pairs) {
      const [first, last] = pair.split(" ");
      // As in a web address: /people/annexample
      if (joined.includes(first + last) || joined.includes(last + first)) {
        return true;
      }
    }
    return said.some((word, i) =>
      alone.has(word) ||
      said.slice(i + 1, i + 1 + APART).some((next) =>
        pairs.has(`${word} ${next}`) || pairs.has(`${next} ${word}`)
      )
    );
  };
}
