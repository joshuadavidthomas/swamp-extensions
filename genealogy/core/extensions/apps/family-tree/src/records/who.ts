import type { ViewPerson } from "../data/view.ts";

const tidy = (text: string) =>
  text.normalize("NFC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/\s+/g, " ").trim();
const LETTER = "\\p{L}\\p{N}";
const ADDRESS = /\b(?:https?:\/\/|www\.)\S+/g;
/** "A-20 (Some Name)", where the name can have brackets of its own. */
const FILED = /\b[A-Z]+-\d+ \(((?:[^()]|\([^()]*\))+)\)/g;
/** A whole ID, and not part of a longer one, a file name or an address. */
const ID = new RegExp(
  `(?<![${LETTER}/.#_@-])[${LETTER}]+(?:[-_][${LETTER}]+)*(?![${LETTER}_/#@-]|\\.[${LETTER}])`,
  "gu",
);

/**
 * Whether a name stands on its own. "Ann Low" isn't somebody in "Mary Ann Low",
 * "Ann Low Carter", "Ann Low, Jr." or "Ann Low (Carter)". Missing one is better
 * than putting a record on a stranger's page.
 */
function standsAlone(before: string, after: string): boolean {
  // "Mary ", "J. " and "Mrs. ", but not the end of a sentence: "in Kentucky. ".
  return !/(?:[\p{L}\p{N}'-]|\p{Lu}(?:[\p{L}'"-]*|\p{L}{0,3}\.) )$/u
    .test(before) &&
    !/^(?:[\p{L}\p{N}]|[-'](?!s\b)[\p{L}\p{N}]| ["(]?\p{Lu})/u.test(after) &&
    !/^,? \(?(?:jr|sr|junior|senior|esq|ii|iii|iv|[2-9](?:nd|rd|th)|the (?:elder|younger))\b/i
      .test(after);
}

/**
 * Finds the people a record's note names, for records saved before anyone could
 * say who they may be about. Only an exact ID or an exact full name counts. A
 * name two people go by is nobody's.
 */
export function noteReader(
  people: readonly ViewPerson[],
): (note: string) => string[] {
  const ids = new Map(people.map((p) => [p.id, p.sameAs ?? p.id]));
  /** Null: more than one person goes by it. */
  const names = new Map<string, string | null>();
  for (const { id, name } of people) {
    const key = tidy(name);
    if (!key.includes(" ")) continue;
    const who = ids.get(id)!;
    names.set(key, names.has(key) && names.get(key) !== who ? null : who);
  }
  for (const { id, variants } of people) {
    for (const other of variants.map(tidy)) {
      if (names.has(other) && names.get(other) !== ids.get(id)) {
        names.set(other, null);
      }
    }
  }
  /** The longest first, so "Ann Low (Carter)" is never taken for "Ann Low". */
  const byFirstWord = new Map<string, string[]>();
  for (const name of [...names.keys()].sort((a, b) => b.length - a.length)) {
    const first = name.split(" ")[0];
    byFirstWord.set(first, [...byFirstWord.get(first) ?? [], name]);
  }

  return (note) => {
    const found = new Set<string>();
    const add = (who: string | null | undefined) => {
      if (who) found.add(who);
    };
    let text = tidy(note.replace(ADDRESS, " "));
    text = text.replace(FILED, (_, name: string) => {
      add(names.get(name.trim()));
      return ";";
    });
    for (const match of text.matchAll(ID)) {
      const id = match[0];
      const index = match.index;
      // An ID of one plain word could be any word, unless it is called an ID.
      if (/[-_\d]/.test(id) || /\bperson: ?$/i.test(text.slice(0, index))) {
        add(ids.get(id));
      }
    }
    let end = 0;
    for (const match of text.matchAll(/[^\s(";]+/g)) {
      const word = match[0];
      const index = match.index;
      if (index < end) continue;
      const name = byFirstWord.get(word)?.find((n) => text.startsWith(n, index));
      if (!name) continue;
      const before = text.slice(0, index);
      const after = text.slice(index + name.length);
      if (!standsAlone(before, after)) continue;
      add(names.get(name));
      end = index + name.length;
    }
    return [...found];
  };
}
