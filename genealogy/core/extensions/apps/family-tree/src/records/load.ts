import type { DataQueryReply, SwampClient } from "@swamp-club/app-sdk";
import { TYPE } from "../data/queries.ts";
import type { JsonRecord } from "../data/stored.ts";

/**
 * Everything the record list needs, straight from what is saved. Only the few
 * fields it shows are asked for: the transcriptions stay where they are.
 */
export type Row = JsonRecord & {
  owner: string;
  name: string;
  at: string;
};
export type Part = "citation" | "page" | "mark" | "mayBe" | "evidence" | "event";
export type Kept = Record<Part, ReadonlyMap<string, Row>>;

const PAGE = 1000;
/** Something can be saved a while before it can be seen, so look back a bit. */
const OVERLAP_MS = 5 * 60_000;

const specs = (type: string, ...names: string[]) =>
  `modelType == ${JSON.stringify(type)} && dataType == "resource" && specName in ${
    JSON.stringify(names)
  }`;
/** A field somebody left out is an error in CEL, and the row would be dropped. */
const field = (name: string, missing = '""') =>
  `has(attributes.${name}) ? attributes.${name} : ${missing}`;
const fields = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, field(name)]));

type PartSpec = { where: string; select: Record<string, string> };

/** What to ask for, and what each answer is called here. */
const PARTS = {
  citation: {
    where: specs(TYPE.record, "citation"),
    select: fields(
      "title",
      "form",
      "date",
      "repository",
      "url",
      "part",
      "partChangedAt",
      "note",
    ),
  },
  page: {
    where: specs(TYPE.record, "scanInfo", "workingCopy"),
    select: {
      spec: "specName",
      ...fields("file", "sha256", "made"),
      bytes: field("bytes", "0"),
      read: field("read", "true"),
      // A file from disk gives its whole path, which is long and of no use here.
      addedFrom:
        'has(attributes.addedFrom) && !attributes.addedFrom.startsWith("/") ? attributes.addedFrom : ""',
      added: field("at"),
    },
  },
  // Readings are long, so only their timestamp and evidence basis are asked for.
  mark: {
    where: specs(TYPE.record, "reading", "settlement", "dispute"),
    select: {
      spec: "specName",
      recordedAt: field("at"),
      basis: field("basis", "null"),
    },
  },
  mayBe: {
    where: specs(TYPE.record, "mayBeAbout"),
    select: { people: field("people", "[]"), ...fields("by") },
  },
  evidence: {
    where: specs(TYPE.claim, "evidence"),
    select: fields("record"),
  },
  event: {
    where: specs(TYPE.person, "profile"),
    select: {
      records:
        "has(attributes.events) ? attributes.events.map(e, has(e.records) ? e.records : []) : []",
    },
  },
} satisfies Record<Part, PartSpec>;
const NAMES = Object.keys(PARTS) as Part[];

type PageQuery = {
  predicate: string;
  select: string;
  limit: number;
  sort: { field: "createdAt"; direction: "asc" };
  cursor?: string;
};

async function load(
  client: SwampClient,
  part: Part,
  since: string | null,
): Promise<Row[]> {
  const { where, select } = PARTS[part];
  const columns = {
    owner: "modelName",
    name: "name",
    at: "createdAt",
    ...select,
  };
  const names = Object.keys(columns);
  const found: Row[] = [];
  let cursor: string | undefined;
  do {
    const query: PageQuery = {
      predicate: since
        ? `${where} && createdAt > ${JSON.stringify(since)}`
        : where,
      // Rows without the names of their fields are about a third smaller.
      select: `[${Object.values(columns).map((c) => `(${c})`).join(", ")}]`,
      limit: PAGE,
      sort: { field: "createdAt", direction: "asc" },
    };
    if (cursor) query.cursor = cursor;
    const { data } = await client.request<DataQueryReply>("data.query", query);
    if (data.projected?.shape === "list") {
      found.push(
        ...data.projected.rows.map((row) =>
          Object.fromEntries(names.map((n, i) => [n, row[i]])) as Row
        ),
      );
    }
    cursor = data.nextCursor;
  } while (cursor);
  return found;
}

const newest = (kept: Kept) =>
  NAMES.flatMap((part) => [...kept[part].values()])
    .reduce((last, { at }) => at > last ? at : last, "");

/** All of it, or only what was saved since `kept` was read. */
export async function loadRows(
  client: SwampClient,
  kept: Kept | null,
): Promise<Kept> {
  const last = kept ? newest(kept) : "";
  const since = last
    ? new Date(Date.parse(last) - OVERLAP_MS).toISOString()
    : null;
  const parts = await Promise.all(
    NAMES.map(async (part) => {
      const fresh = await load(client, part, since);
      const rows = new Map(since ? kept![part] : []);
      for (const row of fresh) rows.set(`${row.owner} ${row.name}`, row);
      return [part, rows] as const;
    }),
  );
  return Object.fromEntries(parts) as Record<Part, Map<string, Row>>;
}

/**
 * Keeps the rows up to date, one question at a time. Files can arrive faster
 * than they can be asked about, so what comes meanwhile waits for the next turn.
 */
export class RowKeeper {
  kept: Kept | null = null;
  #busy: Promise<void> | null = null;
  #again = false;
  #whole = false;
  #stopped = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: SwampClient,
    private readonly onChange: (kept: Kept | null, error: string | null) => void,
  ) {}

  /** `whole` starts over, which is the only way to notice something deleted. */
  refresh(whole = false): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (whole) this.#whole = true;
    this.#again = true;
    this.#busy ??= this.#run().finally(() => {
      this.#busy = null;
    });
    return this.#busy;
  }

  /** Soon, and once for everything that changes until then. */
  later(whole = false, ms = 1500) {
    if (this.#stopped) return;
    if (whole) this.#whole = true;
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      void this.refresh();
    }, ms);
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #run() {
    while (this.#again && !this.#stopped) {
      this.#again = false;
      const whole = this.#whole;
      this.#whole = false;
      try {
        const next = await loadRows(this.client, whole ? null : this.kept);
        if (this.#stopped) return;
        this.kept = next;
        this.onChange(this.kept, null);
      } catch (reason) {
        if (this.#stopped) return;
        if (whole) this.#whole = true;
        this.onChange(
          this.kept,
          reason instanceof Error ? reason.message : String(reason),
        );
      }
    }
  }
}
