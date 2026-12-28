import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import {
  type CalendarPoint,
  DateInput,
  GenealogyDate,
  parseDate,
  sameDate,
  siteDate,
  toGedcomDate,
} from "../../../_shared/domain/dates.ts";
import { decodeStoredDate } from "../../../_shared/storage.ts";

/** Kind, first date and second date, as short text. */
const short = (date: GenealogyDate | null | undefined) => {
  const say = (p?: CalendarPoint) =>
    p
      ? [
        p.year,
        "month" in p ? p.month : undefined,
        "day" in p ? p.day : undefined,
      ].filter(Boolean).join("-")
      : "";
  if (!date) return null;
  const start = date.kind === "phrase" ? "" : say(date.start);
  const end = date.kind === "between" || date.kind === "from_to"
    ? say(date.end)
    : "";
  return [date.kind, start, end].filter(Boolean).join(" ");
};
const READS: [string, string, string][] = [
  // What was written, what it means, and what GEDCOM calls it.
  ["1892", "exact 1892", "1892"],
  ["December 1958", "exact 1958-12", "DEC 1958"],
  ["1912-04-27", "exact 1912-4-27", "27 APR 1912"],
  ["27 April 1912", "exact 1912-4-27", "27 APR 1912"],
  ["April 27, 1912", "exact 1912-4-27", "27 APR 1912"],
  ["Sept. 3rd, 1880", "exact 1880-9-3", "3 SEP 1880"],
  ["29 February 1904", "exact 1904-2-29", "29 FEB 1904"],
  ["about 1820", "about 1820", "ABT 1820"],
  ["abt. 1845", "about 1845", "ABT 1845"],
  ["c.1845", "about 1845", "ABT 1845"],
  ["bef 1860", "before 1860", "BEF 1860"],
  ["by 2 October 1952", "by 1952-10-2", "BEF 2 OCT 1952"],
  ["aft 1910", "after 1910", "AFT 1910"],
  ["between 1840 and 1845", "between 1840 1845", "BET 1840 AND 1845"],
  [
    "Nov 1863 to Jun 1865",
    "from_to 1863-11 1865-6",
    "FROM NOV 1863 TO JUN 1865",
  ],
  ["1840–1845", "from_to 1840 1845", "FROM 1840 TO 1845"],
  ["from 1840", "from_to 1840", "FROM 1840"],
  [
    "3-4 June 1880",
    "from_to 1880-6-3 1880-6-4",
    "FROM 3 JUN 1880 TO 4 JUN 1880",
  ],
];
const LEFT = [
  "31 June 1901",
  "29 February 1900",
  "1912-13-01",
  "1901-02", // February, or two years?
  "3/4/1880", // March or April?
  "1913 or 1915",
  "between 1845 and 1840",
  "about 1840 to 1845",
  "undated stone",
  "died 1880",
  "Ma 1880",
  "880",
  "summer 1880",
];

Deno.test("dates are read as people write them, and the words are kept", () => {
  for (const [raw, means, gedcom] of READS) {
    const date = parseDate(raw)!;
    assertEquals([short(date), date.raw], [means, raw], raw);
    const { date: payload, phrase } = toGedcomDate(date);
    assertEquals(payload, gedcom, raw);
    // Words that GEDCOM has no place for go beside it.
    assertEquals(phrase, date.kind === "exact" ? undefined : raw);
  }
});

Deno.test("words that aren't one date stay words, with a year to sort by", () => {
  for (const raw of LEFT) {
    assertEquals(parseDate(raw), null, raw);
    const date = decodeStoredDate(raw)!;
    assertEquals([date.raw, short(date)], [raw, "phrase"]);
    assertEquals(toGedcomDate(date), { date: "", phrase: raw });
    const { error } = DateInput.safeParse(raw);
    assertStringIncludes(error!.issues[0].message, `"${raw}" can't be read`);
  }
  assertEquals(decodeStoredDate("1913 or 1915")!.sort, "1913");
  assertEquals("sort" in decodeStoredDate("undated stone")!, false);
});

Deno.test("a date read again is the same date", () => {
  for (const raw of [...READS.map(([raw]) => raw), ...LEFT]) {
    const date = decodeStoredDate(raw)!;
    assertEquals(decodeStoredDate(date), date, raw);
    assertEquals(decodeStoredDate(JSON.parse(JSON.stringify(date))), date, raw);
    assertEquals(DateInput.parse(date), date, raw);
    assertEquals(GenealogyDate.parse(date), date, raw);
  }
});

Deno.test("reading what is saved never fails, whatever it is", () => {
  for (
    const odd of [
      null,
      undefined,
      "",
      " ",
      0,
      1892,
      [],
      {},
      { raw: "" },
      { raw: 3 },
      { kind: "exact" },
    ]
  ) assertEquals(decodeStoredDate(odd), undefined, JSON.stringify(odd));
  // A shape nobody writes still keeps its words.
  for (
    const broken of [
      {
        raw: "31 June 1901",
        kind: "exact",
        start: { year: 1901, month: 6, day: 31 },
      },
      { raw: "x", kind: "someday" },
      { raw: "x", kind: "between", start: { year: 1900 } },
    ]
  ) {
    assertEquals(
      decodeStoredDate(broken)?.kind,
      "phrase",
      JSON.stringify(broken),
    );
  }
  // Legacy stored "by ..." under kind "before" upgrades transparently to "by".
  const legacyBy = decodeStoredDate({
    kind: "before",
    raw: "by 2 October 1952",
    start: { year: 1952, month: 10, day: 2 },
    sort: "1952-10-02",
  })!;
  assertEquals(legacyBy.kind, "by");
  assertEquals(toGedcomDate(legacyBy), {
    date: "BEF 2 OCT 1952",
    phrase: "by 2 October 1952",
  });
  // Day without month is rejected by the canonical schema.
  assertEquals(
    GenealogyDate.safeParse({
      kind: "exact",
      raw: "x",
      start: { year: 1880, day: 15 },
      sort: "1880",
    }).success,
    false,
  );
});

Deno.test("a site's own way of writing a date is read by its rules", () => {
  const fromSite = siteDate("4/3/1880", "1880-04-03")!;
  assertEquals(short(fromSite), "exact 1880-4-3");
  assertEquals(fromSite.raw, "4/3/1880");
  assertEquals(fromSite.kind === "exact" && fromSite.inferred, true);
  assertEquals(toGedcomDate(fromSite), {
    date: "3 APR 1880",
    phrase: "4/3/1880",
  });
  assertEquals(short(siteDate("n.d.", "n.d.")), "phrase");
  assertEquals(siteDate("", ""), undefined);
});

Deno.test("two dates are the same when they mean the same, but by isn't before", () => {
  const same = (a: string, b: string) =>
    sameDate(decodeStoredDate(a), decodeStoredDate(b));
  assertEquals(same("1912-04-27", "27 April 1912"), true);
  assertEquals(same("abt 1820", "about 1820"), true);
  assertEquals(same("1820", "about 1820"), false);
  assertEquals(same("by 1860", "before 1860"), false);
  assertEquals(same("1913 or 1915", "1913 or 1916"), false);
  assertEquals(sameDate(undefined, undefined), true);
});
