import { assertEquals, assertNotEquals } from "jsr:@std/assert@1.0.15";
import type { Decision } from "../../../_shared/claim_rules.ts";
import { buildFile, type File, reviewLists } from "../../../_shared/file.ts";
import { FileAs } from "../../../_shared/jobs.ts";
import { packet, uncited } from "../../../_shared/packet.ts";
import { standingOf } from "../../../_shared/record_rules.ts";
import type { JsonRecord, StoredRecord } from "../../../_shared/runtime.ts";
import { evidenceNow, votesOn } from "../../../_shared/trial.ts";
import { buildView } from "../../../_shared/view.ts";
import { worthReading } from "../../../_shared/to_read.ts";
import { shouldRead } from "../../../research/extensions/behaviors/reader.ts";
import { buildTree } from "./tree.ts";

const day = (n: number) => `2026-01-0${n}T00:00:00Z`;
type Spec = [string, JsonRecord];
const items = (modelName: string, specs: Spec[]): StoredRecord[] =>
  specs.map(([specName, attributes], i) => ({
    modelType: "",
    name: `${specName}-${i}`,
    modelName,
    specName,
    attributes,
  }));

/** Said last of all, so anything that looks at the newest change would see it. */
const SAID: Spec = ["mayBeAbout", {
  people: ["ann", "abel"],
  by: "somebody-1",
  at: day(9),
}];
const records = (said: boolean) =>
  new Map(
    Object.entries<Spec[]>({
      will: [
        ["citation", { title: "A will", form: "image", locator: "p. 1" }],
        ["scanInfo", { file: "will.jpg", at: day(1) }],
        ["reading", { reader: "a", text: "x", blind: true, at: day(2) }],
        ["reading", { reader: "b", text: "x", blind: true, at: day(2) }],
        ["settlement", { by: "c", differences: "none", text: "x", at: day(3) }],
      ],
      // On file, unread and naming nobody.
      deed: [
        ["citation", { title: "A deed", form: "image" }],
        ["scanInfo", { file: "deed.jpg", read: false, at: day(1) }],
      ],
      // Never read, because it is only stored.
      waiting: [
        ["citation", { title: "A tax list", form: "image" }],
        ["scanInfo", { file: "tax.jpg", at: day(1) }],
      ],
    }).map(([name, specs]) => [
      name,
      items(name, said ? [...specs, SAID] : specs),
    ]),
  );

const claims = new Map(
  ["signed", "trial"].map((name, i) => [
    name,
    items(name, [
      ["proposal", {
        statement: {
          kind: i ? "mother" : "father",
          subject: "ann",
          object: i ? "ruth" : "abel",
        },
        reason: "r",
      }],
      ["evidence", {
        record: "will",
        effect: "supports",
        direct: true,
        informed: true,
        informant: "her father",
        says: "s",
        at: day(4),
      }],
      ["case", {
        by: "judge",
        confidence: "probable",
        argument: "a",
        at: day(5),
      }],
    ]),
  ]),
);
const file = (said: boolean): File => {
  const onFile = records(said);
  const plain = buildFile(new Map(), records(false), claims, []);
  // One vote is in, on the evidence before anyone said who it may be about.
  const trial = [
    ...claims.get("trial")!,
    ...items("trial", [["verdict", {
      by: "judge",
      model: "claude-opus-5-6",
      vote: "probable",
      argument: "a",
      weakestPoint: "w",
      searched: "s",
      leads: [],
      basis: evidenceNow(plain.claims[1], plain.records),
      at: day(6),
    }]]),
  ];
  const decision: Decision = {
    claim: "signed",
    from: "owner",
    decision: "approved",
    by: "owner",
    reason: "",
    basis: { case: day(5), will: `supports ${day(4)} ${day(3)}` },
    at: day(6),
  };
  return buildFile(
    new Map([
      items("ann", [["profile", { name: "Ann Example" }]]),
      items("abel", [["profile", { name: "Abel Example" }]]),
    ].map((d) => [d[0].modelName, d])),
    onFile,
    new Map([["signed", claims.get("signed")!], ["trial", trial]]),
    [decision],
  );
};

Deno.test("who a record may be about changes no claim, trial or tree", () => {
  const before = file(false);
  const after = file(true);
  assertEquals(after.claims, before.claims);
  assertEquals(after.claims[0].status, "signed_off");
  assertEquals(after.records, before.records);
  assertEquals(reviewLists(after), reviewLists(before));
  const [, trial] = after.claims;
  assertEquals(votesOn(trial, after.records).length, 1);
  const view = (f: File) =>
    buildView(
      f,
      buildTree(f, { proband: "ann", probands: [], recheckDays: 90 }, day(9)),
    );
  assertEquals(view(after), view(before));
  // A dispute at the same moment does all of that, so the test can tell.
  const disputed = new Map(records(false));
  disputed.set("will", [
    ...disputed.get("will")!,
    ...items("will", [["dispute", { by: "x", reason: "r", at: day(9) }]]),
  ]);
  assertNotEquals(
    standingOf(disputed.get("will")),
    before.records.get("will"),
  );
});

Deno.test("nor what a judge or the owner is given to read", () => {
  const around = { questions: [], searches: [], verdicts: [] };
  for (const forJudge of [true, false]) {
    for (const claim of ["signed", "trial"]) {
      const page = (f: File) => packet(f, claim, around, new Map(), forJudge);
      assertEquals(page(file(true)), page(file(false)));
      assertEquals(page(file(true)).includes("somebody-1"), false);
    }
  }
  // Not even as a record that might be worth citing.
  assertEquals(uncited(file(true), file(true).claims[0]), []);
});

Deno.test("nor what gets read, and nobody is sent to read one because of it", () => {
  const before = records(false);
  const after = records(true);
  const waiting = (all: typeof before) => worthReading([], ["will"], all);
  assertEquals(waiting(after), waiting(before));
  assertEquals(waiting(after), ["will", "waiting"]);
  for (const [name, data] of after) {
    for (const pass of [1, 2] as const) {
      const failed = {
        record: name,
        tries: 3,
        notBefore: null,
        gaveUp: true,
        error: "",
        at: day(5),
      };
      for (const attempt of [null, failed]) {
        const go = (d: StoredRecord[]) =>
          shouldRead(d, "reader-1", pass, attempt, day(9));
        assertEquals(go(data), go(before.get(name)!), `${name} ${pass}`);
      }
    }
  }
});

Deno.test("a download can say who it may be about when it is queued", () => {
  const given = { record: "will-2", title: "A will", mayBeAbout: ["ann-low"] };
  assertEquals(FileAs.parse(given).mayBeAbout, ["ann-low"]);
  assertEquals(
    FileAs.parse({ ...given, mayBeAbout: undefined }).mayBeAbout,
    undefined,
  );
  assertEquals(
    FileAs.safeParse({ ...given, mayBeAbout: ["Ann Low"] }).success,
    false,
  );
});
