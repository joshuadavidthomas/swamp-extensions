import { assertEquals } from "jsr:@std/assert@1.0.15";
import type { JsonRecord, StoredRecord } from "../../../_shared/runtime.ts";
import { basisOf } from "../../../_shared/claim_rules.ts";
import { buildFile } from "../../../_shared/file.ts";
import { readClaim, readRecord } from "../apps/family-tree/src/data/stored.ts";
import { basisShown } from "../apps/family-tree/src/review/seen.ts";

const day = (n: number) => `2026-01-0${n}T00:00:00Z`;
type Spec = [string, JsonRecord];
const items = (modelName: string, specs: Spec[]): StoredRecord[] =>
  specs.map(([specName, attributes]) => ({
    modelType: "",
    name: specName,
    modelName,
    specName,
    attributes,
  }));

// If these two ever differ, the app can't approve anything.
Deno.test("the app and sign-off agree on what a claim rests on", () => {
  const cite: Spec = ["citation", { title: "t", form: "image" }];
  const page = (at: number, over = {}): Spec => [
    "scanInfo",
    { file: "a.jpg", at: day(at), ...over },
  ];
  const read = (reader: string, at: number): Spec => [
    "reading",
    { reader, text: "x", blind: true, at: day(at) },
  ];
  const settle = (at: number): Spec => [
    "settlement",
    { by: "x", differences: "d", text: "x", at: day(at) },
  ];
  const dispute = (at: number): Spec => [
    "dispute",
    { by: "x", reason: "r", at: day(at) },
  ];
  const records = {
    settled: [cite, page(1), read("a", 2), read("b", 3), settle(4)],
    unsettled: [cite, page(1), read("a", 2), read("b", 3)],
    unread: [cite, page(1)],
    "new-page": [cite, page(1), read("a", 2), settle(3), page(4)],
    "unread-page": [cite, page(1), read("a", 2), page(4, { read: false })],
    disputed: [cite, page(1), read("a", 2), dispute(5)],
    "read-again": [cite, page(1), read("a", 2), dispute(3), read("b", 6)],
    uncited: [page(1), read("a", 2)],
  };
  const cited = [...Object.keys(records), "not-on-file"];
  const claim = items("claim", [
    ["proposal", {
      statement: { kind: "father", subject: "a", object: "b" },
      reason: "r",
    }],
    ...cited.map((record, i): Spec => ["evidence", {
      record,
      effect: i % 2 ? "supports" : "contradicts",
      direct: true,
      says: "s",
      at: day(7),
    }]),
    ["case", {
      by: "x",
      confidence: "probable",
      argument: "a",
      at: day(8),
    }],
  ]);
  const stored = new Map(
    Object.entries(records).map(([name, specs]) => [name, items(name, specs)]),
  );
  const file = buildFile(new Map(), stored, new Map([["claim", claim]]), []);
  const shown = (data: StoredRecord[]) =>
    data.map((d) => ({ ...d, content: d.attributes }));
  assertEquals(
    basisShown(
      readClaim("claim", shown(claim)),
      new Map(
        [...stored].map((
          [name, data],
        ) => [name, readRecord(name, shown(data))]),
      ),
    ),
    basisOf(file.claims[0], file.records),
  );
});
