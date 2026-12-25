// SPDX-License-Identifier: MIT
/** Reads land descriptions the way deeds and patents write them. @module */

/** Part of a section, as shares of the way east and south of its NW corner. */
export type Box = { west: number; north: number; east: number; south: number };
export type Part = { section: number; box: Box };
export type Corner = { section: number; east: number; south: number };

const QUOTE = (text: string) => JSON.stringify(text.trim());

/** Capitals, abbreviations and plain fractions, without the filler words. */
function plain(text: string): string {
  return text.toUpperCase()
    .replaceAll("½", "1/2").replaceAll("¼", "1/4").replaceAll("§", " SEC ")
    .replace(
      /\b(NORTH|SOUTH)[- ]?(EAST|WEST)(ERN)?\b/g,
      (_, a, b) => a[0] + b[0],
    )
    .replace(/\b(NORTH|SOUTH|EAST|WEST)(ERN)?\b/g, (_, a) => a[0])
    .replace(/\b(ONE[- ])?(FOURTH|QUARTER|QTR)\b/g, "1/4")
    .replace(/\b(ONE[- ])?HALF\b/g, "1/2")
    .replace(/\b(OF|THE|ALL|WHOLE|IN)\b/g, " ")
    .replace(/\s+/g, " ").trim();
}

/** "S1/2 NE1/4 Sec. 11", "the southwest quarter of section 4", or "SWSW 1". */
export function readPart(text: string): Part {
  let rest = plain(text);
  const numbered = /\bSEC(?:TION|T)?\b\.?\s*(?:NO\.?\s*)?(\d{1,2})\b\.?/.exec(
    rest,
  );
  if (!numbered) {
    throw new Error(
      `${QUOTE(text)} names no section. Write it like "NW1/4 Sec 14".`,
    );
  }
  const section = Number(numbered[1]);
  if (section < 1 || section > 36) {
    throw new Error(`${QUOTE(text)}: sections run from 1 to 36.`);
  }
  rest = rest.replace(numbered[0], " ").trim();
  if (/\bLOTS?\b/.test(rest)) {
    throw new Error(
      `${
        QUOTE(text)
      }: numbered lots have their own shapes, so give the lot's bounds instead.`,
    );
  }
  if (/[,;&]|\bAND\b/.test(rest)) {
    throw new Error(
      `${QUOTE(text)} is more than one piece. List each piece by itself.`,
    );
  }
  const steps: string[] = [];
  const left = rest.replace(
    /(NE|NW|SE|SW)\s*(?:1\/4|4)?(?![\d/])|([NSEW])\s*(?:1\/2|2)(?![\d/])/g,
    (_, quarter, half) => {
      steps.push(quarter ?? half);
      return "";
    },
  ).replace(/[\s.]/g, "");
  if (left) {
    throw new Error(
      `Can't read ${QUOTE(left)} in ${
        QUOTE(text)
      }. Use halves and quarters, such as "S1/2 NE1/4 Sec 11".`,
    );
  }
  // The largest piece is written last: SW1/4 of the NE1/4.
  const box = steps.reverse().reduce<Box>((outer, step) => {
    const x = (outer.west + outer.east) / 2;
    const y = (outer.north + outer.south) / 2;
    return {
      west: step.includes("E") ? x : outer.west,
      east: step.includes("W") ? x : outer.east,
      north: step.includes("S") ? y : outer.north,
      south: step.includes("N") ? y : outer.south,
    };
  }, { west: 0, north: 0, east: 1, south: 1 });
  return { section, box };
}

const isCorner = (text: string) => /\bCOR(NER)?\b/i.test(text);

/** "SE corner of the SW1/4 of Sec 11". */
export function readCorner(text: string): Corner {
  const found = /^(NE|NW|SE|SW) COR(?:NER)?\b\.?(.*)$/.exec(plain(text));
  if (!found) {
    throw new Error(
      `Can't read the corner ${
        QUOTE(text)
      }. Write it like "SE corner of SW1/4 Sec 11".`,
    );
  }
  const { section, box } = readPart(found[2]);
  return {
    section,
    east: found[1].includes("E") ? box.east : box.west,
    south: found[1].includes("S") ? box.south : box.north,
  };
}

const FEET: [RegExp, number][] = [
  [/^(ch|chs|chain|chains)$/, 66],
  [/^(l|lk|lks|link|links)$/, 0.66],
  [/^(p|po|pole|poles|rd|rds|rod|rods|perch|perches)$/, 16.5],
  [/^(ft|foot|feet)$/, 1],
  [/^(yd|yds|yard|yards)$/, 3],
  [/^(mi|mile|miles)$/, 5280],
];

const amount = (text: string) =>
  text.trim().split(/\s+/).reduce((sum, bit) => {
    const [top, bottom] = bit.split("/").map(Number);
    return sum + (bottom ? top / bottom : top);
  }, 0);

const NUMBER = String.raw`\d+(?:\.\d+)?(?:\s+\d+/\d+)?`;

export function readDistance(text: string): number {
  let feet = 0;
  const left = text.replace(
    new RegExp(`(${NUMBER}|\\d+/\\d+)\\s*([a-z]+)\\.?`, "gi"),
    (whole, count, unit) => {
      const known = FEET.find(([name]) => name.test(unit.toLowerCase()));
      if (!known) return whole;
      feet += amount(count) * known[1];
      return "";
    },
  ).replace(/\band\b|[\s,;.]/gi, "");
  if (left || feet <= 0) {
    throw new Error(
      `Can't read the distance ${
        QUOTE(text)
      }. Use chains and links, poles, or feet.`,
    );
  }
  return feet;
}

/** One side of a survey. */
export type Call = {
  text: string;
  /** Degrees clockwise from north, when the call gives a direction. */
  bearing?: number;
  feet?: number;
  /** A place the side runs to that we can find by ourselves. */
  to?: Corner | "start";
};

const BEARING = new RegExp(
  String
    .raw`^(N|S)(?:orth|outh)?\.?\s*(${NUMBER})\s*(?:°|degrees?|degs?\.?|d\b)?\s*` +
    String
      .raw`(?:(\d+)\s*(?:['′’]|minutes?|mins?\.?|m\b))?\s*(E|W)(?:ast|est)?\b\.?`,
  "i",
);
const STRAIGHT = /^(?:due\s+)?(north|south|east|west|[NSEW])\b\.?/i;
const TURNS: Record<string, number> = { N: 0, E: 90, S: 180, W: 270 };

/** "N 45° 30' W 12 chains 44 links to a black oak", or "to the beginning". */
export function readCall(text: string): Call {
  const line = text.trim().replace(/^then(ce)?\b[\s,]*/i, "");
  const cut = /(?:^|\s)to\s+(.*)$/i.exec(line);
  const run = cut ? line.slice(0, cut.index).trim() : line;
  const end = cut?.[1] ?? "";
  const to = /\b(beginning|start)\b/i.test(end)
    ? "start" as const
    : isCorner(end) && /\bsec|§/i.test(end)
    ? readCorner(end)
    : undefined;
  if (!run) {
    if (!to) {
      throw new Error(
        `${QUOTE(text)} has no direction, and we can't tell where it ends.`,
      );
    }
    return { text, to };
  }
  const slant = BEARING.exec(run);
  const straight = slant ? null : STRAIGHT.exec(run);
  let bearing: number;
  if (slant) {
    const angle = amount(slant[2]) + Number(slant[3] ?? 0) / 60;
    if (angle > 90) {
      throw new Error(`${QUOTE(text)} turns more than 90 degrees.`);
    }
    const north = slant[1].toUpperCase() === "N";
    const east = slant[4].toUpperCase() === "E";
    bearing = north
      ? (east ? angle : 360 - angle)
      : 180 + (east ? -angle : angle);
  } else if (straight) {
    bearing = TURNS[straight[1][0].toUpperCase()];
  } else {
    throw new Error(
      `Can't read the direction in ${
        QUOTE(text)
      }. Write it like "N 45 30' W 12 chains".`,
    );
  }
  const length = run.slice((slant ?? straight)![0].length).replace(
    /^[\s,]+/,
    "",
  );
  if (!length && to) return { text, to };
  return { text, bearing: bearing % 360, feet: readDistance(length), to };
}

/** "35N", "T35N" or "4 1/2 S", as the survey's own columns have it. */
export function readTownship(text: string, directions: "NS" | "EW") {
  const found = new RegExp(
    `^[TR]?\\.?\\s*(\\d{1,3})(?:\\s+([123])/([24]))?\\s*([${directions}])\\.?$`,
  ).exec(plain(text));
  if (!found) {
    throw new Error(
      `Can't read ${QUOTE(text)}. Write it like "${
        directions === "NS" ? "35N" : "2W"
      }".`,
    );
  }
  return {
    number: found[1].padStart(3, "0"),
    // The survey counts a part township in quarters.
    fraction: found[2] ? String(Number(found[2]) * 4 / Number(found[3])) : "0",
    direction: found[4],
  };
}
