import type { Profile } from "../data/stored.ts";

export type Why = "living";

/**
 * Public exports exclude anyone who is living (or has no deceased profile on
 * file) and trust what the owner marked as deceased.
 */
export function whyHidden(
  profiles: (Profile | null | undefined)[],
): Why | null {
  const deceased = profiles.length > 0 &&
    profiles.every((p) => p?.status === "deceased");
  return deceased ? null : "living";
}

const words = (text: string) =>
  // "Ann's" is Ann, and "O'Neil" is one word.
  text.normalize("NFKD").replace(/['’]s\b/gi, "")
    .replace(/[\u0300-\u036f'’]/g, "").toLowerCase()
    .match(/\p{L}+/gu) ?? [];
const NOT_NAMES = new Set([
  // Titles and honorifics
  "mr",
  "mrs",
  "miss",
  "ms",
  "dr",
  "rev",
  "col",
  "capt",
  // Generational suffixes
  "jr",
  "sr",
  "ii",
  "iii",
  "iv",
  // Articles and placeholders
  "the",
  "of",
  "unknown",
  // Relationship descriptors
  "wife",
  "husband",
  "widow",
  "son",
  "daughter",
  "child",
  "mother",
  "father",
]);
/** How far apart a first name and surname may be: "Ann B. C. Example". */
const APART = 4;

export type Hidden = { names: string[]; why: Why };

/**
 * Tells whether a text gives away someone living who was left out. A first
 * name on its own is enough, since stories call people by it.
 */
export function revealer(hidden: Hidden[]): (text: string) => boolean {
  const pairs = new Set<string>();
  const alone = new Set<string>();
  for (const { names } of hidden) {
    for (const name of names) {
      const parts = words(name.replace(/\([^)]*\)/g, " "))
        .filter((w) => !NOT_NAMES.has(w));
      if (parts.length === 0) continue;
      const last = parts.at(-1)!;
      if (parts.length === 1) alone.add(last);
      else for (const first of parts.slice(0, -1)) pairs.add(`${first} ${last}`);
      alone.add(parts[0]);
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
