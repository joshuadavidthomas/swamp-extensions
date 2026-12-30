import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import type { Decision, Verdict } from "../../_shared/claim_rules.ts";
import { buildFile, type File, reviewLists } from "../../_shared/file.ts";
import {
  openOnlineToGet,
  packet,
  questionsAbout,
} from "../../_shared/packet.ts";
import { cannotVote, hear } from "../../_shared/panel.ts";
import type { JsonRecord, StoredRecord } from "../../_shared/runtime.ts";
import { evidenceNow } from "../../_shared/trial.ts";
import { buildTree } from "./tree.ts";

type Spec = [string, JsonRecord];
const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
const items = (owner: string, specs: Spec[]): StoredRecord[] =>
  specs.map(([specName, attributes], i) => ({
    modelType: "",
    name: `${specName}-${i}`,
    specName,
    modelName: owner,
    attributes,
  }));
const record = (name: string): [string, StoredRecord[]] => [
  name,
  items(name, [
    ["citation", {
      title: name,
      form: "image",
      legibility: "clear_print",
      locator: "p. 1",
    }],
    ["scanInfo", {}],
    ["reading", { reader: "a", text: "x", blind: true, at: day(1) }],
  ]),
];
const evidence = (name: string, at = 2): Spec => ["evidence", {
  record: name,
  effect: "supports",
  direct: true,
  informed: true,
  informant: "her mother, who was there",
  says: "s",
  at: day(at),
}];

/** Claims that each parent is the father of "me", with what judges left. */
function build(
  saved: Record<string, Spec[]>,
  decisions: Decision[] = [],
): File {
  return buildFile(
    new Map([["me", []]]),
    new Map([record("r1"), record("r2")]),
    new Map(
      Object.entries(saved).map(([parent, specs]) => [
        parent,
        items(parent, [
          ["proposal", {
            statement: { kind: "father", subject: "me", object: parent },
            reason: "r",
          }],
          ...specs,
        ]),
      ]),
    ),
    decisions,
  );
}
const MODELS = ["claude-opus-5-6", "gpt-6.3-astra", "gemini-4-neon"];
const verdict = (
  file: File,
  vote: string,
  judge: number,
  at: number,
  over = {},
): Verdict => ({
  by: "judge",
  model: MODELS[judge],
  vote: vote as Verdict["vote"],
  argument: `argument ${judge}`,
  weakestPoint: `weak ${judge}`,
  searched: "s",
  rivals: [],
  unread: [],
  leads: [{ what: `look ${judge}`, promise: "high" }],
  basis: evidenceNow(file.claims[0], file.records),
  at: day(at),
  ...over,
});
/** Hold a trial, saving what each judge leaves for the next. */
function trial(
  votes: string[],
  { decisions = [], others = {}, start = [evidence("r1")] }: {
    decisions?: Decision[];
    others?: Record<string, Spec[]>;
    start?: Spec[];
  } = {},
) {
  let specs = start;
  let file = build({ dad: specs, ...others }, decisions);
  let heard: ReturnType<typeof hear> | undefined;
  for (const [i, vote] of votes.entries()) {
    const v = verdict(file, vote, i, 10 + i);
    assertEquals(cannotVote(file, file.claims[0], v), null);
    heard = hear(file, "dad", v);
    specs = [
      ...specs.filter(([s]) => !["case", "ruling"].includes(s)),
      ["verdict", v],
      ...(heard.case ? [["case", heard.case] as Spec] : []),
      ...(heard.ruling ? [["ruling", heard.ruling] as Spec] : []),
      ...(heard.admission ? [["admission", heard.admission] as Spec] : []),
    ];
    file = build({ dad: specs, ...others }, decisions);
  }
  return { file, specs, heard: heard!, claim: file.claims[0] };
}
const owner = (
  claim: string,
  decision: Decision["decision"],
  at: number,
  basis = {},
): Decision => ({
  claim,
  from: "owner",
  decision,
  by: "o",
  reason: "no",
  basis,
  at: day(at),
});

Deno.test("only judges who all find it proven let a claim in", () => {
  const cases: [string[], string | undefined, string, boolean][] = [
    [["proven"], undefined, "draft", false],
    [["proven", "proven"], "proven", "signed_off", true],
    [["probable", "probable"], "probable", "ready", false],
    [["proven", "probable"], undefined, "draft", false],
    [["proven", "probable", "proven"], "proven", "ready", false],
    [["proven", "probable", "probable"], "probable", "ready", false],
    [["proven", "reject", "probable"], "probable", "ready", false],
    [["proven", "reject", "proven"], "proven", "ready", false],
    [["reject", "probable", "reject"], "reject", "draft", false],
    [["reject", "reject"], "reject", "draft", false],
  ];
  for (const [votes, outcome, status, admitted] of cases) {
    const label = votes.join(" ");
    const { heard, claim } = trial(votes);
    assertEquals(heard.ruling?.outcome, outcome, label);
    assertEquals(claim.status, status, label);
    assertEquals(heard.ruling?.admitted ?? false, admitted, label);
    assertEquals(heard.admission !== null, admitted, label);
  }
});

Deno.test("what the panel let in is marked apart from what the owner signed", () => {
  const { file } = trial(["proven", "proven"]);
  const dad =
    buildTree(file, { proband: "me", probands: [], recheckDays: 90 }, day(20))
      .positions[1];
  assertEquals([dad.person, dad.approvedBy], ["dad", "panel"]);
  const lists = reviewLists(file);
  assertEquals(lists.byPanel.map((c) => c.claim), ["dad"]);
  assertEquals(lists.toReview, []);
});

Deno.test("the owner overrules the panel, and the panel never overrules them", () => {
  const { specs } = trial(["proven", "proven"]);
  const after = build({ dad: specs }, [owner("dad", "sent_back", 15)]);
  assertEquals(after.claims[0].status, "sent_back");
  const again = trial(["proven", "proven"], {
    decisions: [owner("dad", "sent_back", 5)],
  });
  assertEquals(again.heard.admission, null);
  assertEquals(again.claim.status, "ready");
  assertStringIncludes(reviewLists(again.file).toReview[0].why[0], "sent this");
});

Deno.test("the panel can't let in a claim that clashes with the tree", () => {
  const other = trial(["proven", "proven"]).specs;
  const { heard, claim } = trial(["proven", "proven"], {
    others: { stranger: other },
  });
  assertEquals(heard.admission, null);
  assertStringIncludes(heard.ruling!.note, "can't both stand");
  assertEquals(claim.status, "ready");
});

Deno.test("one company has one vote, and a decided trial needs new evidence", () => {
  const refused = (votes: string[], judge: number, start?: Spec[]) => {
    const { file, claim } = trial(votes, { start });
    return cannotVote(file, claim, verdict(file, "probable", judge, 20));
  };
  assertStringIncludes(refused(["proven"], 0)!, "another company");
  assertEquals(refused(["proven"], 1), null);
  assertStringIncludes(refused(["reject", "reject"], 2)!, "New evidence");
  assertStringIncludes(refused(["proven", "proven"], 2)!, "already in");
  const { specs } = trial(["reject", "reject"]);
  const file = build({ dad: [...specs, evidence("r2", 12)] });
  assertEquals(file.claims[0].status, "draft");
  const v = verdict(file, "probable", 0, 20);
  assertEquals(cannotVote(file, file.claims[0], v), null);
  assertEquals(hear(file, "dad", v).ruling, null);
});

Deno.test("a judge can't call it proven past the rules", () => {
  const file = build({ dad: [evidence("r1")] });
  const check = (vote: string, over = {}) =>
    cannotVote(file, file.claims[0], verdict(file, vote, 0, 10, over));
  assertStringIncludes(check("proven", { unread: ["will"] })!, "will");
  assertStringIncludes(check("proven", { rivals: [{ who: "j" }] })!, "j is");
  assertEquals(check("probable", { unread: ["will"] }), null);
  assertStringIncludes(check("proven", { searched: "" })!, "what was searched");
  const vague = build({ dad: [evidence("r1")] });
  delete vague.claims[0].evidence[0].informant;
  const on = (file: File, vote: string, unsearched = false) =>
    cannotVote(file, file.claims[0], verdict(file, vote, 0, 10), unsearched);
  assertStringIncludes(on(vague, "proven")!, "without saying who");
  assertEquals(on(vague, "probable"), null);
  assertStringIncludes(on(file, "proven", true)!, "No saved search");
  assertEquals(on(file, "proven"), null);
  const bare = build({ dad: [] });
  const vote = (v: string) =>
    cannotVote(bare, bare.claims[0], verdict(bare, v, 0, 10));
  assertStringIncludes(vote("probable")!, "No supporting evidence");
  assertEquals(vote("reject"), null);
});

Deno.test("a link settled before informants were asked for stays settled", () => {
  const { specs } = trial(["proven", "proven"]);
  const old = specs.map(([spec, a]): Spec =>
    spec === "evidence" ? [spec, { ...a, informant: undefined }] : [spec, a]
  );
  assertEquals(build({ dad: old }).claims[0].status, "signed_off");
});

Deno.test("dissent is kept, and rejected claims pass on the judges' leads", () => {
  const split = trial(["proven", "probable", "proven"]);
  const [waiting] = reviewLists(split.file).toReview;
  assertEquals(waiting.votes, "2-1");
  assertEquals(waiting.dissent, [
    "gpt-6.3-astra said probable: weak 1 argument 1",
  ]);
  assertEquals(split.heard.case?.by, "claude-opus-5-6 and gemini-4-neon");
  const { heard, claim } = trial(["reject", "proven", "reject"]);
  assertEquals(heard.leads.map((l) => l.what), ["look 0", "look 2"]);
  assertEquals(claim.why, ["Judges rejected it 2-1. weak 0 weak 2"]);
});

Deno.test("judges don't see each other's views, and the owner does", () => {
  const around = { questions: [], searches: [], verdicts: [] };
  const one = trial(["proven"]).file;
  assertEquals(reviewLists(one).onTrial[0].judged, ["Anthropic"]);
  const { file } = trial(["probable", "probable"]);
  const judge = packet(file, "dad", around, new Map(), true);
  for (const hidden of ["argument 0", "weak 1", "ready", "2-0"]) {
    assertEquals(judge.includes(hidden), false, hidden);
  }
  assertStringIncludes(packet(file, "dad", around), "argument 0");
  assertEquals(packet(one, "dad", around).includes("argument 0"), false);
});

Deno.test("unfetched open or browser to_get records block proven verdicts and appear in claim packets", () => {
  const file = build({ dad: [evidence("r1")] });
  const questions = [
    {
      modelType: "@josh/genealogy/question",
      modelName: "q-dad",
      specName: "question",
      name: "question",
      attributes: {
        asks: "Who was me's father?",
        about: ["me"],
        status: "open",
      },
    },
    {
      modelType: "@josh/genealogy/question",
      modelName: "q-dad",
      specName: "toGet",
      name: "to-get-census",
      attributes: {
        id: "census-1860",
        what: "1860 US Census",
        where: "FamilySearch 1:1:MHDL-54V",
        access: "browser",
        outcome: "",
      },
    },
    {
      modelType: "@josh/genealogy/question",
      modelName: "q-dad",
      specName: "toGet",
      name: "to-get-order",
      attributes: {
        id: "probate-order",
        what: "Courthouse probate packet",
        where: "County clerk",
        access: "order",
        outcome: "",
      },
    },
    {
      modelType: "@josh/genealogy/question",
      modelName: "q-dad",
      specName: "toGet",
      name: "to-get-closed",
      attributes: {
        id: "census-1870",
        what: "1870 US Census",
        where: "FamilySearch 1:1:MHKZ-QXX",
        access: "open",
        outcome: "Downloaded as census-1870",
      },
    },
  ];
  const asked = questionsAbout(file.claims[0], questions);
  const online = openOnlineToGet(asked, "2026-12-30T12:00:00Z");
  assertEquals(online, [
    "1860 US Census (FamilySearch 1:1:MHDL-54V, browser on q-dad)",
  ]);

  const md = packet(file, "dad", { questions, searches: [], verdicts: [] });
  assertStringIncludes(md, "Online record still unfetched: 1860 US Census");
  assertEquals(md.includes("Online record still unfetched: Courthouse"), false);
  assertEquals(md.includes("Online record still unfetched: 1870"), false);

  const refused = cannotVote(
    file,
    file.claims[0],
    verdict(file, "proven", 0, 10),
    false,
    online,
  );
  assertStringIncludes(
    refused!,
    "Online record still unfetched: 1860 US Census",
  );
  // Probable verdicts are still allowed if judges want to weigh partial evidence.
  assertEquals(
    cannotVote(
      file,
      file.claims[0],
      verdict(file, "probable", 0, 10),
      false,
      online,
    ),
    null,
  );
});
