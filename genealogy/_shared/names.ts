/** How many letters to add, drop or change to turn one word into the other. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        next[j - 1] + 1,
        row[j] + 1,
        row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length];
}

const SHORT = new Map<string, string>([
  ["alexr", "alexander"],
  ["benj", "benjamin"],
  ["chas", "charles"],
  ["danl", "daniel"],
  ["edwd", "edward"],
  ["eliz", "elizabeth"],
  ["geo", "george"],
  ["jas", "james"],
  ["jno", "john"],
  ["jos", "joseph"],
  ["margt", "margaret"],
  ["richd", "richard"],
  ["robt", "robert"],
  ["saml", "samuel"],
  ["thos", "thomas"],
  ["wm", "william"],
]);
const TITLES = new Set([
  "mr",
  "mrs",
  "miss",
  "dr",
  "rev",
  "col",
  "capt",
  "maj",
  "gen",
  "lt",
  "sgt",
  "judge",
  "esq",
  "jr",
  "sr",
]);

/** The words of a name, without titles or a reader's [notes]. */
export const nameWords = (name: string): string[] =>
  (name.replace(/\[[^\]]*\]/g, " ").toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f'’]/g, "").match(/\p{L}+/gu) ?? [])
    .filter((w) => !TITLES.has(w)).map((w) => SHORT.get(w) ?? w);

function sameWord(a: string, b: string): boolean {
  if (a.length === 1 || b.length === 1) return a[0] === b[0];
  // Mary and Mark differ by a letter, and Cornelius and Cornelia by two.
  const slips = Math.min(a.length, b.length) < 5 ? 0 : 1;
  return a[0] === b[0] && distance(a, b) <= slips;
}

/**
 * Could these be one name? Word order doesn't matter, since a census puts the
 * surname first. A lone first name or surname matches nothing.
 */
export function couldBeSameName(a: string, b: string): boolean {
  const wordsA = nameWords(a);
  const wordsB = nameWords(b);
  const fewer = wordsA.length <= wordsB.length ? wordsA : wordsB;
  const more = wordsA.length <= wordsB.length ? wordsB : wordsA;
  if (fewer.length < 2) return false;
  const left = [...more];
  let inFull = 0;
  // Whole words first, so an initial can't use up the word another needs.
  for (const word of fewer.toSorted((x, y) => y.length - x.length)) {
    const same = left.indexOf(word);
    const i = same >= 0 ? same : left.findIndex((w) => sameWord(word, w));
    if (i < 0) return false;
    if (word.length > 1 && left[i].length > 1) inFull++;
    left.splice(i, 1);
  }
  return inFull > 0;
}
