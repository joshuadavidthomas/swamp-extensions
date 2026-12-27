import { assertEquals } from "jsr:@std/assert@1.0.15";
import { notColdYet, rankLeaf, workLeft } from "../../../_shared/leads.ts";
import type { JsonRecord, StoredRecord } from "../../../_shared/runtime.ts";

const AT = "2026-06-01T00:00:00Z";
type Spec = [string, JsonRecord];
const work = (status: string, ...specs: Spec[]) =>
  workLeft(
    "q",
    ([["question", { status, note: "why", about: ["p"] }], ...specs] as Spec[])
      .map(([specName, attributes]): StoredRecord => ({
        name: specName,
        specName,
        modelName: "q",
        modelType: "",
        attributes,
      })),
    AT,
  )!;
const lead = (what: string, over = {}): Spec => ["lead", { what, ...over }];
const get = (access: string, over = {}): Spec => [
  "toGet",
  { what: access, access, ...over },
];

Deno.test("good leads come first, and weak or closed ones don't count", () => {
  const w = work(
    "open",
    lead("old, with no promise given"),
    lead("will", { promise: "high" }),
    lead("same name", { promise: "low" }),
    lead("done", { promise: "high", outcome: "no" }),
  );
  assertEquals(w.leads, ["will", "old, with no promise given"]);
  assertEquals(w.high, 1);
});

Deno.test("a leaf is ranked by what can be done next", () => {
  const rank = (
    w: ReturnType<typeof work>[],
    { generation = 9, treeCheckDue = false } = {},
  ) => rankLeaf({ work: w, generation, treeCheckDue }).rank;
  assertEquals(rank([], { generation: 4 }), "hot");
  assertEquals(rank([]), "warm");
  assertEquals(rank([work("open", lead("a will"))]), "hot");
  assertEquals(rank([work("open", get("browser"))]), "hot");
  const refused = get("browser", { retryAfter: "2026-07-01T00:00:00Z" });
  assertEquals(rank([work("open", refused)]), "warm");
  assertEquals(rank([work("open", get("order"))]), "needs_owner");
  assertEquals(rank([work("blocked")]), "needs_owner");
  assertEquals(rank([work("cold")]), "cold");
  assertEquals(rank([work("cold")], { treeCheckDue: true }), "warm");
  // New evidence brings a cold question back.
  assertEquals(rank([work("cold", lead("a new will"))]), "hot");
  assertEquals(rank([work("cold"), work("open")]), "warm");
});

Deno.test("a question isn't cold while anything is left to try", () => {
  const left = (w: ReturnType<typeof work>, over = {}) =>
    notColdYet({
      work: w,
      trees: [],
      searched: new Set(["fold3"]),
      skipped: ["census-1950"],
      sites: ["fold3", "census-1950"],
      ...over,
    }).length;
  assertEquals(left(work("open")), 0);
  assertEquals(left(work("open", lead("x", { promise: "low" }))), 0);
  assertEquals(left(work("open", lead("x"))), 1);
  assertEquals(left(work("open", get("open"), get("order"))), 2);
  assertEquals(left(work("open"), { trees: ["p"], searched: new Set() }), 2);
});
