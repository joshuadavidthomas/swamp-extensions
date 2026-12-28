import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.15";
import type {
  Context,
  JsonRecord,
  StoredRecord,
} from "../../../_shared/runtime.ts";
import { standingOf } from "../../../_shared/record_rules.ts";
import {
  basisOf,
  basisRecordKey,
  type Decision,
  notAsSeen,
  problemsWith,
  Statement,
} from "../../../_shared/claim_rules.ts";
import { evidenceNow } from "../../../_shared/trial.ts";
import {
  buildFile,
  type ByOwner,
  canKnowFirsthand,
  contradictions,
} from "../../../_shared/file.ts";
import type { Work } from "../../../_shared/leads.ts";
import { decide } from "../../../_shared/decide.ts";
import { decodeStoredPerson } from "../../../_shared/storage.ts";
import { behavior as claimBehavior } from "./claim.ts";
import { buildTree, personPage } from "./tree.ts";
import { holder } from "../../../research/extensions/behaviors/question.ts";
import { addTo } from "./person.ts";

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

const cite = (over = {}): Spec => ["citation", {
  title: "t",
  form: "image",
  locator: "book 1, page 2",
  ...over,
}];
const scan: Spec = ["scanInfo", {}];
const read = (reader: string, at = 1, blind = true): Spec => ["reading", {
  reader,
  text: "x",
  blind,
  at: day(at),
}];
const settle = (at = 3): Spec => ["settlement", {
  by: "owner",
  differences: "none",
  text: "x",
  at: day(at),
}];
const good: Spec[] = [cite(), scan, read("a"), read("b", 2), settle()];
const problem = (...specs: Spec[]) => standingOf(items("r", specs))?.problem;

Deno.test("only an original, a scan or family testimony can carry a claim", () => {
  for (const form of ["derivative", "index", "authored", "public_tree"]) {
    const p = problem(cite({ form }), scan, read("a"), read("b"), settle());
    assertEquals(p?.includes("Find and read the original"), true, form);
  }
  assertEquals(problem(cite({ form: "family_testimony" }), read("dad")), null);
  assertEquals(
    problem(cite(), read("a"), read("b"), settle()),
    "called an image, but no scan is stored.",
  );
});

Deno.test("a page added later means reading the record again", () => {
  const page = (at: number, over = {}): Spec => [
    "scanInfo",
    { at: day(at), ...over },
  ];
  assertEquals(
    problem(...good, page(4)),
    "has a new page, and has not been read again.",
  );
  assertEquals(problem(...good, page(4, { read: false })), null);
  const again = [read("a", 5), read("b", 6)];
  assertEquals(problem(...good, page(4), ...again)?.includes("compared"), true);
  assertEquals(problem(cite(), scan, page(4), ...again, settle(7)), null);
});

Deno.test("handwriting needs two readers and a comparison; clear print needs one", () => {
  assertEquals(problem(cite(), scan), "has not been read.");
  const another =
    "needs another reading by someone who hasn't seen the others.";
  assertEquals(problem(cite(), scan, read("a")), another);
  // Seeing an earlier reading makes it a check, not a second reading.
  assertEquals(
    problem(cite(), scan, read("a"), read("b", 2, false), settle()),
    another,
  );
  assertEquals(
    problem(cite(), scan, read("a"), read("a", 2), settle()),
    another,
  );
  assertEquals(
    problem(cite(), scan, read("a"), read("b", 2)),
    "has readings nobody has compared.",
  );
  assertEquals(problem(...good), null);
  const print = cite({ legibility: "clear_print" });
  assertEquals(problem(print, scan, read("a", 1, false)), null);
  const dispute: Spec = ["dispute", { at: day(4) }];
  assertEquals(
    problem(print, scan, read("a"), dispute, read("b", 5)),
    another,
  );
});

type Made = { claims?: [string, Spec[]][]; decisions?: Decision[] };
const records = (extra: [string, Spec[]][] = []): ByOwner =>
  new Map(
    [["r1", good], ["r2", good], ...extra].map(([n, s]) => [
      n as string,
      items(n as string, s as Spec[]),
    ]),
  );
const file = (
  { claims = [], decisions = [] }: Made,
  recs = records(),
) =>
  buildFile(
    new Map([["me", []]]),
    recs,
    new Map(claims.map(([n, s]) => [n, items(n, s)])),
    decisions,
  );
const evidence = (record: string, over = {}): Spec => ["evidence", {
  record,
  effect: "supports",
  direct: false,
  says: "s",
  at: day(5),
  ...over,
}];
const argued = (over = {}): Spec => ["case", {
  by: "agent",
  confidence: "probable",
  argument: "a",
  at: day(6),
  ...over,
}];
const claim = (
  kind: string,
  subject: string,
  object: string,
  ...specs: Spec[]
): [string, Spec[]] => [
  `${object}-${kind}-${subject}`,
  [
    ["proposal", { statement: { kind, subject, object }, reason: "r" }],
    ...(specs.length > 0 ? specs : [evidence("r1"), argued()]),
  ],
];
const RIGHT = `supports ${day(5)} ${day(3)}`;
const approve = (name: string, basis = {}): Decision => ({
  claim: name,
  from: "owner",
  decision: "approved",
  by: "owner",
  reason: "",
  basis: { case: day(6), r1: RIGHT, ...basis },
  at: day(7),
});
/** What stops these being approved together. */
const refusals = (f: ReturnType<typeof file>, ...names: string[]) =>
  decide(f, { claims: names, by: "owner", note: "" }, day(8)).problems;
const statusOf = (f: ReturnType<typeof file>, name: string) =>
  f.claims.find((c) => c.name === name)?.status;

Deno.test("proven needs an informed direct record or two originals, that can be found, and a note of what was searched", () => {
  const check = (e: Spec[], over = {}) => {
    const f = file(
      {
        claims: [
          claim(
            "father",
            "c",
            "p",
            ...e,
            argued({ confidence: "proven", ...over }),
          ),
        ],
      },
      records([
        ["letter", [cite({ form: "family_testimony" }), read("a")]],
        ["lost", [cite({ locator: " " }), ...good.slice(1)]],
      ]),
    );
    return problemsWith(f.claims[0], f.records).length === 0;
  };
  const two = [evidence("r1"), evidence("r2")];
  const outright = [evidence("r1", { direct: true, informed: true })];
  const searched = "x";
  assertEquals(check(outright, { searched }), true);
  assertEquals(check(outright), false);
  assertEquals(check(outright, { searched, rivals: [{ who: "j" }] }), false);
  assertEquals(check(outright, { searched, unread: ["will"] }), false);
  assertEquals(check([evidence("r1", { direct: true })], { searched }), false);
  for (const record of ["letter", "lost"]) {
    const told = [evidence(record, { direct: true, informed: true })];
    assertEquals(check(told, { searched }), false, record);
  }
  // A letter counts when its writer knew the people, and we know who wrote it.
  const letter = (over = {}) => [
    evidence("letter", {
      direct: true,
      informed: true,
      knewThem: true,
      informant: "A brother, who grew up with them",
      ...over,
    }),
  ];
  assertEquals(check(letter(), { searched }), true);
  assertEquals(check(letter(), { searched, unread: ["will"] }), false);
  assertEquals(check(letter({ informant: " " }), { searched }), false);
  assertEquals(check(letter({ direct: false }), { searched }), false);
  assertEquals(
    check([...letter({ direct: false }), evidence("r1")], { searched }),
    false,
  );
  assertEquals(check([evidence("r1"), evidence("lost")], { searched }), false);
  assertEquals(check(two, { searched: "x" }), true);
  assertEquals(check(two), false);
  assertEquals(check(two, { searched: "x", unread: ["warrant file"] }), false);
  assertEquals(check(two, { searched: "x", rivals: [{ who: "j" }] }), false);
  assertEquals(
    check(two, { searched: "x", rivals: [{ who: "j", ruledOutBy: "age" }] }),
    true,
  );
});

Deno.test("copies of one record, or two pages of it, count once", () => {
  const holds = (over: JsonRecord) => {
    const f = file(
      {
        claims: [claim(
          "father",
          "c",
          "p",
          evidence("r1"),
          evidence("other"),
          argued({ confidence: "proven", searched: "x" }),
        )],
      },
      records([["other", [cite(over), ...good.slice(1)]]]),
    );
    return problemsWith(f.claims[0], f.records).length === 0;
  };
  assertEquals(holds({}), true);
  assertEquals(holds({ copyOf: "r1" }), false);
  assertEquals(holds({ partOf: "r1" }), false);
  assertEquals(holds({ partOf: "other" }), true);
});

Deno.test("a name that was ruled out can't support a claim about that person", () => {
  const no = claim("is_not", "r1#m1", "amos");
  const father = claim(
    "father",
    "ruth",
    "amos",
    evidence("r1", { names: ["r1#m1"] }),
    argued(),
  );
  const open = file({ claims: [no, father] });
  assertEquals(statusOf(open, father[0]), "ready");
  const ruled = file({ claims: [no, father], decisions: [approve(no[0])] });
  assertEquals(statusOf(ruled, father[0]), "draft");
  assertEquals(ruled.claims[1].why, [
    "r1#m1 has been ruled out as amos.",
  ]);
  const yes = claim("is", "r1#m1", "amos");
  const both = file({ claims: [no, yes], decisions: [approve(no[0])] });
  assertEquals(refusals(both, yes[0]).length, 1);
});

Deno.test("a sign-off lapses when what it rested on changes, not when support is added", () => {
  const status = (specs: Spec[], recs = records()) => {
    const c = claim("father", "c", "p", ...specs);
    return statusOf(
      file({ claims: [c], decisions: [approve(c[0])] }, recs),
      c[0],
    );
  };
  const base = [evidence("r1"), argued()];
  assertEquals(status(base), "signed_off");
  assertEquals(status([...base, evidence("r2")]), "signed_off");
  assertEquals(
    status([...base, evidence("r2", { effect: "contradicts", answer: "no" })]),
    "changed",
  );
  assertEquals(status([evidence("r1", { at: day(8) }), argued()]), "changed");
  assertEquals(status([evidence("r1"), argued({ at: day(8) })]), "changed");
  const reread = records([["r1", [...good, read("c", 9)]]]);
  assertEquals(status(base, reread), "changed");
});

Deno.test("nothing reaches the tree unsigned, and a fallen link detaches the rest", () => {
  const dad = claim("father", "me", "dad");
  const gran = claim("mother", "dad", "gran");
  const great = claim("father", "gran", "great");
  const tree = (...signed: string[]) => {
    const f = file({
      claims: [dad, gran, great],
      decisions: signed.map((n) => approve(n)),
    });
    return {
      f,
      ...buildTree(f, { proband: "me", probands: [], recheckDays: 90 }, day(9)),
    };
  };
  const show = (p: { number: string; person: string }[]) =>
    p.map((x) => `${x.number} ${x.person}`);
  const none = tree();
  assertEquals(show(none.positions), ["1 me"]);
  assertEquals(show(none.drafts), ["2 dad", "5 gran", "10 great"]);
  // Dead ends follow drafts too, or an imported tree would have none.
  assertEquals(show(none.deadEnds), ["1 me", "2 dad", "5 gran", "10 great"]);
  assertEquals(none.deadEnds.map((d) => d.missing.length), [1, 1, 1, 2]);
  assertEquals(none.deadEnds.some((d) => d.signedOff), true);
  assertEquals(none.toReview.length, 3);
  assertEquals(show(tree(dad[0], gran[0], great[0]).positions), [
    "1 me",
    "2 dad",
    "5 gran",
    "10 great",
  ]);
  const broken = tree(dad[0], great[0]);
  assertEquals(show(broken.positions), ["1 me", "2 dad"]);
  assertEquals(statusOf(broken.f, great[0]), "signed_off");
});

Deno.test("a couple can fill two places, and each path stands alone", () => {
  const claims = [
    claim("father", "me", "dad"),
    claim("mother", "me", "mom"),
    claim("father", "dad", "nathaniel"),
    claim("father", "mom", "nathaniel"),
  ];
  const places = (names: string[]) =>
    buildTree(
      file({ claims, decisions: names.map((n) => approve(n)) }),
      { proband: "me", probands: [], recheckDays: 90 },
      day(9),
    ).positions.filter((p) => p.person === "nathaniel").map((p) => p.number);
  const names = claims.map(([n]) => n);
  assertEquals(places(names), ["4", "6"]);
  assertEquals(places(names.slice(0, 3)), ["4"]);
});

Deno.test("dead ends are found from every root, and say which ones they belong to", () => {
  const claims = [
    claim("father", "me", "dad"),
    claim("mother", "me", "mum"),
    claim("father", "dad", "shared"),
    claim("father", "wife", "her-dad"),
    claim("father", "cousin", "aunt-or-uncle"),
    claim("father", "aunt-or-uncle", "shared"),
    // The same person again, one step further back.
    claim("mother", "her-dad", "shared"),
    claim("same_person", "wife-again", "wife"),
    claim("father", "stranger", "far-off"),
  ];
  const people = new Map<string, StoredRecord[]>(
    ["me", "wife", "wife-again", "cousin", "stranger"].map((
      id,
    ) => [id, items(id, [["profile", { name: id }]])]),
  );
  const claimNames = claims.map(([name]) => name);
  const meDad = claimNames[0];
  const same = claimNames[7];
  const f = buildFile(
    people,
    records(),
    new Map(claims.map(([n, s]) => [n, items(n, s)])),
    [approve(meDad), approve(same)],
  );
  const from = (proband: string, probands: string[], work: Work[] = []) =>
    buildTree(f, { proband, probands, recheckDays: 90 }, day(9), work);
  const ends = (tree: ReturnType<typeof from>) =>
    Object.fromEntries(
      tree.deadEnds.map((d) => [d.person, `${d.number} ${d.roots.join()}`]),
    );

  const alone = from("me", []);
  assertEquals(alone.probands, ["me"]);
  assertEquals(ends(alone), {
    dad: "2 me",
    mum: "3 me",
    shared: "4 me",
  });

  // Named twice, once under another ID, and once as the default.
  const all = from("me", ["wife-again", "cousin", "wife", "me"]);
  assertEquals(all.probands, ["me", "wife-again", "cousin"]);
  assertEquals(ends(all), {
    dad: "2 me",
    mum: "3 me",
    shared: "4 me,wife-again,cousin",
    wife: "1 wife-again",
    "her-dad": "2 wife-again",
    cousin: "1 cousin",
    "aunt-or-uncle": "2 cousin",
  });
  assertEquals([all.positions, all.drafts], [alone.positions, alone.drafts]);
  const signed = (person: string) =>
    all.deadEnds.find((d) => d.person === person)!.signedOff;
  assertEquals(["wife", "her-dad", "dad"].map(signed), [true, false, true]);

  assertThrows(() => from("me", ["wife", "ghost"]), Error, "ghost");
  assertThrows(() => from("ghost", ["wife"]), Error, "ghost");
});

Deno.test("someone close to any root counts as recent", () => {
  const line = ["me", "p2", "p3", "p4", "p5", "p6", "p7"];
  const claims = [
    ...line.slice(1).map((parent, i) => claim("father", line[i], parent)),
    claim("father", "aged-aunt", "p7"),
  ];
  const f = { ...file({ claims }) };
  f.people = new Map([
    ["me", decodeStoredPerson([])],
    ["aged-aunt", decodeStoredPerson([])],
  ]);
  const last = (probands: string[]) => {
    const end = buildTree(
      f,
      { proband: "me", probands, recheckDays: 90 },
      day(9),
    )
      .deadEnds.find((d) => d.person === "p7")!;
    return [end.rank, end.number, end.roots.join()];
  };
  assertEquals(last([]), ["warm", "64", "me"]);
  assertEquals(last(["aged-aunt"]), ["hot", "64", "me,aged-aunt"]);
});

Deno.test("what can be known firsthand depends on dates and testimony, not on the tree", () => {
  const people = (about: JsonRecord) =>
    new Map(
      ["child", "parent"].map((id) => [
        id,
        items(id, [["profile", { name: id, ...about }]]),
      ]),
    );
  const knows = (about: JsonRecord, ...cited: Spec[]) => {
    const f = buildFile(
      people(about),
      records([
        ["letter", [cite({ form: "family_testimony" }), read("a")]],
      ]),
      // Neither of them is linked to anybody's tree.
      new Map([claim("father", "child", "parent", ...cited, argued())].map((
        [n, s],
      ) => [n, items(n, s)])),
      [],
    );
    return canKnowFirsthand(f, f.claims[0], day(9));
  };
  const died = (date: string) => ({ events: [{ type: "death", date }] });
  assertEquals(knows({ status: "living" }), true);
  assertEquals(knows(died("1990")), true);
  assertEquals(knows(died("1890")), false);
  assertEquals(knows({}), false);
  const told = { direct: true, informed: true };
  assertEquals(knows(died("1890"), evidence("letter", told)), true);
  assertEquals(knows(died("1890"), evidence("r1", told)), false);
});

Deno.test("two signed fathers clash, unless they are the same person", () => {
  const one = claim("father", "c", "p");
  const two = claim("father", "c", "q");
  const same = claim("same_person", "q", "p");
  const claims = [one, two, same];
  const f = file({ claims, decisions: [approve(one[0])] });
  assertEquals(refusals(f, two[0]).length, 1);
  assertEquals(refusals(file({ claims }), one[0], two[0]).length, 1);
  assertEquals(refusals(f, two[0], same[0]), []);
  const merged = file({
    claims,
    decisions: [approve(one[0]), approve(same[0])],
  });
  assertEquals(refusals(merged, two[0]), []);
});

Deno.test("a person's page covers every ID they are known by", () => {
  const claims = [
    claim("father", "c", "p"),
    claim("same_person", "c", "c2"),
    claim("father", "x", "c"),
  ];
  const page = (id: string, ...signed: string[]) =>
    personPage(
      file({ claims, decisions: signed.map((n) => approve(n)) }),
      id,
    );
  assertEquals(page("c2").includes("p is the father of c"), false);
  const merged = page("c2", claims[1][0]);
  assertEquals(merged.includes("p is the father of c"), true);
  assertEquals(merged.includes("c is the father of x"), false);
});

Deno.test("a ruling holds for every ID a person is known by", () => {
  const no = claim("is_not", "r1#m1", "amos");
  const same = claim("same_person", "amos", "amos-2");
  const father = claim(
    "father",
    "ruth",
    "amos-2",
    evidence("r1", { names: ["r1#m1"] }),
    argued(),
  );
  const yes = claim("is", "r1#m1", "amos-2");
  const claims = [no, same, father, yes];
  const ruled = file({ claims, decisions: [approve(no[0])] });
  assertEquals(statusOf(ruled, father[0]), "ready");
  const merged = file({
    claims,
    decisions: [approve(no[0]), approve(same[0])],
  });
  assertEquals(statusOf(merged, father[0]), "draft");
  assertEquals(refusals(merged, yes[0]).length, 1);
  // Merging can also be what breaks things.
  const named = file({ claims, decisions: [approve(no[0]), approve(yes[0])] });
  assertEquals(refusals(named, same[0]).length, 1);
});

Deno.test("a claim sent back without a reason still says why it waits", () => {
  const c = claim("father", "c", "p");
  const why = (reason: string) =>
    file({
      claims: [c],
      decisions: [{ ...approve(c[0]), decision: "sent_back", reason }],
    }).claims[0];
  assertEquals(why("").status, "sent_back");
  assertEquals(why("").why, ["Sent back by the owner."]);
  assertEquals(why("Wrong Amos").why, ["Wrong Amos"]);
});

Deno.test("a batch is judged as a whole, in any order", () => {
  const no = claim("is_not", "r1#m1", "amos");
  const father = claim(
    "father",
    "ruth",
    "amos",
    evidence("r1", { names: ["r1#m1"] }),
    argued(),
  );
  const f = file({ claims: [no, father] });
  assertEquals(refusals(f, no[0], father[0]).length, 1);
  assertEquals(refusals(f, father[0], no[0]).length, 1);
  assertEquals(refusals(f, no[0]), []);
});

Deno.test("nobody can be signed off as their own ancestor", () => {
  const claims = [
    claim("father", "a", "b"),
    claim("mother", "b", "c"),
    claim("father", "c", "a2"),
    claim("same_person", "a2", "a"),
  ];
  const [ab, bc, ca, same] = claims.map(([n]) => n);
  const f = file({ claims, decisions: [ab, bc, ca].map((n) => approve(n)) });
  assertEquals(contradictions(f), []);
  assertEquals(refusals(f, same).length, 1);
  assertEquals(refusals(f, same)[0].includes("own ancestor"), true);
});

Deno.test("refuses a signed-off person who is their own ancestor", () => {
  const claims = [claim("father", "me", "dad"), claim("father", "dad", "me")];
  const f = file({ claims, decisions: claims.map(([n]) => approve(n)) });
  const tree = (proband: string) => () =>
    buildTree(f, { proband, probands: [], recheckDays: 90 }, day(9));
  assertThrows(tree("me"), Error, "own ancestor");
  assertThrows(tree("nobody"), Error, "Nobody on file");
});

Deno.test("statements must fit their kind", () => {
  const ok = (s: JsonRecord) => Statement.safeParse(s).success;
  assertEquals(ok({ kind: "is", subject: "r#m1", object: "p" }), true);
  assertEquals(ok({ kind: "is", subject: "p", object: "q" }), false);
  assertEquals(ok({ kind: "father", subject: "p" }), false);
  assertEquals(ok({ kind: "fact", subject: "p", fact: "died 1849" }), true);
});

Deno.test("a hold on a question runs out", () => {
  const q = {
    asks: "?",
    about: [],
    status: "in_progress" as const,
    note: "",
    claims: [],
    takenBy: "a",
    takenUntil: day(2),
    at: day(1),
  };
  assertEquals(holder(q, day(1)), "a");
  assertEquals(holder(q, day(3)), null);
});

Deno.test("drafting a person again adds to them and loses nothing", () => {
  const saved = addTo(null, {
    name: "Ann Example",
    sex: "female",
    story: "Kept",
    events: [
      { type: "birth", date: "1790" },
      { type: "residence", note: "in Ohio" },
    ],
  });
  const more = addTo(saved, {
    name: "Ann Sample",
    variants: ["Anne"],
    events: [
      { type: "birth", date: "1790", record: "bible" },
      { type: "birth", date: "1792" },
      { type: "residence", date: "1820" },
      { type: "residence" },
    ],
  });
  const nobody = { records: [], participants: [] };
  const year = (n: number) => ({
    raw: `${n}`,
    kind: "exact" as const,
    start: { year: n },
    sort: `${n}`,
  });
  assertEquals(more, {
    name: "Ann Sample",
    variants: ["Ann Example", "Anne"],
    sex: "female",
    status: "living",
    story: "Kept",
    events: [
      // The same fact with its record. Nothing else is close enough to join up.
      { type: "birth", date: year(1790), records: ["bible"], participants: [] },
      { type: "residence", note: "in Ohio", ...nobody },
      { type: "birth", date: year(1792), ...nobody },
      { type: "residence", date: year(1820), ...nobody },
    ],
  });
  assertEquals(addTo(more, { name: "Ann", replace: true }).events, []);
  const living = addTo(null, { name: "Bob Example", status: "living" });
  assertEquals(living.status, "living");
  assertEquals(
    addTo(living, { name: "Bob Example", status: "deceased" }).status,
    "deceased",
  );
});

Deno.test("citing will_a and will-a stores both evidence resources without colliding", async () => {
  const written = new Map<string, JsonRecord>();
  const unused = () => {
    throw new Error("unused in test");
  };
  const context: Context = {
    globalArgs: {},
    definition: { name: "claim-1" },
    signal: new AbortController().signal,
    repoDir: "",
    extensionFile: unused,
    readResource: () => Promise.resolve(null),
    writeResource: (_spec, name, data) => {
      written.set(name, data);
      return Promise.resolve({ name });
    },
    createFileWriter: unused,
    readModelData: (record) => Promise.resolve(items(record, good)),
    queryData: () => Promise.resolve([]),
    dataRepository: { getContent: () => Promise.resolve(null) },
    runModel: () => Promise.resolve({ ok: true, resources: [] }),
  };

  for (const record of ["will-a", "will_a"]) {
    await claimBehavior.methods.cite.execute(
      claimBehavior.methods.cite.arguments.parse({
        record,
        effect: "supports",
        direct: true,
        says: `From ${record}`,
      }),
      context,
    );
  }

  assertEquals(written.size, 2);
  assertEquals(written.has("evidence-will-a"), true);
  assertEquals(written.get("evidence-will-a")?.record, "will-a");
  const hashedKey = [...written.keys()].find((k) => k !== "evidence-will-a");
  assertEquals(hashedKey?.startsWith("evidence--will-a-"), true);
  assertEquals(written.get(hashedKey!)?.record, "will_a");
  // Even a clean record whose name matches the hashed slug+digest stays disjoint.
  const lookalike = hashedKey!.replace(/^evidence--/, "");
  await claimBehavior.methods.cite.execute(
    claimBehavior.methods.cite.arguments.parse({
      record: lookalike,
      effect: "supports",
      direct: true,
      by: "a",
      says: "lookalike clean record",
    }),
    context,
  );
  assertEquals(written.size, 3);
  assertEquals(written.get(`evidence-${lookalike}`)?.record, lookalike);
  assertEquals(written.get(hashedKey!)?.record, "will_a");
});

Deno.test("a record named 'constructor' invalidates both standard and firsthand approvals safely", () => {
  const recs = records([["r1", good], ["constructor", good]]);
  const baseClaim = claim("father", "c", "p", evidence("r1"), argued());
  const fBefore = file({ claims: [baseClaim] }, recs);
  const basis = basisOf(fBefore.claims[0], fBefore.records);

  const standardDecision: Decision = {
    claim: baseClaim[0],
    from: "owner",
    decision: "approved",
    by: "owner",
    reason: "",
    basis,
    at: day(7),
  };
  const firsthandDecision: Decision = {
    ...standardDecision,
    firsthand: true,
  };

  const withContra = claim(
    "father",
    "c",
    "p",
    evidence("r1"),
    evidence("constructor", { effect: "contradicts", at: day(8) }),
    argued(),
  );
  const afterStandard = file(
    { claims: [withContra], decisions: [standardDecision] },
    recs,
  );
  assertEquals(statusOf(afterStandard, withContra[0]), "changed");
  assertEquals(afterStandard.claims[0].why, [
    "constructor now speaks against it.",
    "constructor: contradicts the claim and is unanswered.",
  ]);
  assertEquals(
    notAsSeen(afterStandard.claims, afterStandard.records, {
      [baseClaim[0]]: basis,
    }),
    [`${baseClaim[0]}: changed since it was shown (constructor).`],
  );

  const afterFirsthand = file(
    { claims: [withContra], decisions: [firsthandDecision] },
    recs,
  );
  assertEquals(statusOf(afterFirsthand, withContra[0]), "changed");
  assertEquals(afterFirsthand.claims[0].why, [
    "constructor now speaks against it.",
  ]);
});

Deno.test("a record named 'case' keeps argument invalidation and trial evidence intact", () => {
  const recs = records([["case", good]]);
  const c = claim("father", "c", "p", evidence("case"), argued());
  const f = file({ claims: [c] }, recs);
  const basis = basisOf(f.claims[0], f.records);

  assertEquals(basisRecordKey("case"), "record:case");
  assertEquals(basisRecordKey("r1"), "r1");
  assertEquals(basis, {
    case: day(6),
    "record:case": `supports ${day(5)} ${day(3)}`,
  });

  const decision: Decision = {
    claim: c[0],
    from: "owner",
    decision: "approved",
    by: "owner",
    reason: "",
    basis,
    at: day(7),
  };
  const signed = file({ claims: [c], decisions: [decision] }, recs);
  assertEquals(statusOf(signed, c[0]), "signed_off");

  // Rewriting the claim argument changes basisOf and invalidates approval.
  const rewritten = claim(
    "father",
    "c",
    "p",
    evidence("case"),
    argued({ at: day(8) }),
  );
  const afterRewrite = file(
    { claims: [rewritten], decisions: [decision] },
    recs,
  );
  assertEquals(statusOf(afterRewrite, rewritten[0]), "changed");
  assertEquals(afterRewrite.claims[0].why, ["The argument was rewritten."]);
  assertEquals(
    notAsSeen(afterRewrite.claims, afterRewrite.records, { [c[0]]: basis }),
    [`${c[0]}: changed since it was shown (the argument).`],
  );

  // Changing the record named "case" also invalidates approval and reports "case".
  const reread = records([[
    "case",
    [...good.slice(0, -1), read("c", 9), settle(10)],
  ]]);
  const afterReread = file({ claims: [c], decisions: [decision] }, reread);
  assertEquals(statusOf(afterReread, c[0]), "changed");
  assertEquals(afterReread.claims[0].why, ["case changed."]);
  assertEquals(
    notAsSeen(afterReread.claims, afterReread.records, { [c[0]]: basis }),
    [`${c[0]}: changed since it was shown (case).`],
  );

  // evidenceNow strips only the argument timestamp ("case") and keeps record "case".
  const evBefore = evidenceNow(f.claims[0], f.records);
  const evAfterRewrite = evidenceNow(
    afterRewrite.claims[0],
    afterRewrite.records,
  );
  const evAfterReread = evidenceNow(
    afterReread.claims[0],
    afterReread.records,
  );
  assertEquals(
    evBefore,
    JSON.stringify([["record:case", basis["record:case"]]]),
  );
  assertEquals(evAfterRewrite, evBefore);
  assertEquals(evAfterReread !== evBefore, true);
});
