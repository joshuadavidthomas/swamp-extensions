import { assertEquals } from "jsr:@std/assert@1.0.15";
import type { JsonRecord, StoredRecord } from "../../../_shared/runtime.ts";
import type { Decision } from "../../../_shared/claim_rules.ts";
import { buildFile } from "../../../_shared/file.ts";
import { buildView, View } from "../../../_shared/view.ts";
import { buildTree } from "./tree.ts";

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
const items = (
  owner: string,
  ...specs: [string, JsonRecord][]
): [string, StoredRecord[]] => [
  owner,
  specs.map(([specName, attributes]) => ({
    modelType: "",
    name: specName,
    modelName: owner,
    specName,
    attributes,
  })),
];

const claim = (kind: string, subject: string, object: string) =>
  items(`${kind}-${subject}-${object}`, ["proposal", {
    statement: { kind, subject, object },
    reason: "r",
  }], ["evidence", {
    record: "letter",
    effect: "supports",
    direct: true,
    says: "s",
    at: day(2),
  }], ["case", {
    by: "judge",
    confidence: "probable",
    argument: "A long argument",
    at: day(3),
  }]);
const approved = (name: string): Decision => ({
  claim: name,
  from: "owner",
  decision: "approved",
  by: "owner",
  reason: "",
  basis: { case: day(3), letter: `supports ${day(2)} ${day(1)}` },
  at: day(4),
});

Deno.test("the app's view says what is known, and points to the rest", () => {
  const turnedDown = claim("spouse", "ann", "abel");
  turnedDown[1].push({
    ...turnedDown[1][0],
    specName: "ruling",
    attributes: {
      outcome: "reject",
      votes: "2-0",
      unanimous: true,
      judges: [],
      dissent: [],
      admitted: false,
      note: "",
      leadsFor: [],
      at: day(5),
    },
  });
  const file = buildFile(
    new Map([
      items("ann", ["profile", {
        name: "Ann Example",
        status: "deceased",
        story: "word ".repeat(100),
        events: [
          { type: "birth", note: "undated" },
          { type: "baptism", date: "1801", place: "Barren County" },
          { type: "death", date: "1870", records: ["stone"] },
        ],
      }]),
      items("old", ["profile", { name: "Old Import" }]),
      items("abel", ["profile", { name: "Abel Example" }]),
    ]),
    new Map([
      items(
        "letter",
        ["citation", { title: "A letter", form: "family_testimony" }],
        ["reading", { reader: "a", text: "Every word of it", at: day(1) }],
        ["scanInfo", { file: "letter 1.pdf", bytes: 12, at: day(0) }],
        ["workingCopy", { file: "crop.png", bytes: 3, made: "cropped" }],
      ),
      items("stone", ["citation", {
        title: "Her stone",
        form: "image",
        visibility: "private",
      }]),
      items("unused", ["citation", { title: "Nobody's", form: "image" }]),
    ]),
    new Map([
      claim("father", "ann", "abel"),
      claim("same_person", "old", "ann"),
      claim("mother", "ann", "not-on-file"),
      turnedDown,
    ]),
    [approved("father-ann-abel"), approved("same_person-old-ann")],
  );
  const view = View.parse(buildView(
    file,
    buildTree(file, {
      proband: "ann",
      probands: ["abel", "old", "abel"],
      recheckDays: 90,
    }, day(9)),
  ));

  assertEquals([view.proband, view.probands], ["ann", ["ann", "abel"]]);

  const [ann, old, , missing] = view.people;
  assertEquals(ann.status, "deceased");
  // Neither an unmarked profile nor a missing one is marked deceased.
  assertEquals([old.status, missing.status], [null, null]);
  assertEquals(old.sameAs, "ann");
  assertEquals(missing.id, "not-on-file");
  assertEquals(ann.born, {
    type: "baptism",
    date: "1801",
    place: "Barren County",
  });
  assertEquals(ann.died?.type, "death");
  assertEquals(ann.story.length < 230 && ann.story.endsWith("…"), true);

  const [father, , mother, spouse] = view.claims;
  assertEquals(
    [father, mother, spouse].map((c) => c.rejected),
    [false, false, true],
  );
  assertEquals(
    [father.status, father.approvedBy, father.confidence],
    ["signed_off", "owner", "probable"],
  );
  assertEquals([mother.status, mother.approvedBy], ["ready", undefined]);
  assertEquals(view.toReview.map((c) => c.claim), [mother.claim]);

  assertEquals(view.records.map((r) => r.record), ["letter", "stone"]);
  assertEquals(view.records.map((r) => r.shareable), [false, false]);
  assertEquals(view.records[0].scans, [
    { data: "scan-letter 1.pdf", bytes: 12, copy: false },
    { data: "working-scan-crop.png", bytes: 3, copy: true },
  ]);
  const text = JSON.stringify(view);
  for (const heavy of ["Every word of it", "A long argument"]) {
    assertEquals(text.includes(heavy), false, heavy);
  }
  assertEquals(father.whyTruncated, undefined);
});

Deno.test("buildView marks whyTruncated when a claim has more reasons than shown", () => {
  const many = items(
    "father-ann-abel",
    ["proposal", {
      statement: { kind: "father", subject: "ann", object: "abel" },
      reason: "r",
    }],
    ...["r1", "r2", "r3", "r4", "r5"].map((record): [string, JsonRecord] => [
      "evidence",
      { record, effect: "supports", direct: true, says: "s", at: day(2) },
    ]),
  );
  const file = buildFile(
    new Map([items("ann", ["profile", { name: "Ann Example" }])]),
    new Map(),
    new Map([many]),
    [],
  );
  const view = View.parse(buildView(
    file,
    buildTree(file, { proband: "ann", probands: [], recheckDays: 90 }, day(9)),
  ));
  assertEquals(view.claims[0].why.length, 4);
  assertEquals(view.claims[0].whyTruncated, true);
});
