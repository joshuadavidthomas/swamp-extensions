/** Old and new shapes have to look alike to everything that judges a claim. */
import { assertEquals, assertNotEquals } from "jsr:@std/assert@1.0.15";
import { behavior as bulk } from "./bulk.ts";
import { basisOf } from "../../../_shared/claim_rules.ts";
import { type File, loadFile, reviewLists } from "../../../_shared/file.ts";
import { inMemory, type Runs } from "../../../_shared/in_memory.ts";
import { packet, uncited } from "../../../_shared/packet.ts";
import {
  currentReadings,
  readersNeeded,
  readingsLeft,
  standingOf,
  unreadSince,
} from "../../../_shared/record_rules.ts";
import { evidenceNow, votesOn } from "../../../_shared/trial.ts";
import { buildView } from "../../../_shared/view.ts";
import { behavior as person } from "./person.ts";
import { worthReading } from "../../../_shared/to_read.ts";
import { shouldRead } from "../../../research/extensions/behaviors/reader.ts";
import { behavior as record } from "./record.ts";
import { buildTree, personPage } from "./tree.ts";

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
const OLD_EVENTS = [
  { type: "birth", date: "about 1820", place: "Ohio", record: "will" },
  { type: "draft registration", date: "1863 or 1864", place: "" },
  { type: "residence", date: "", place: "Ohio; Iowa", note: "with Abel" },
  { type: "death", date: "by 2 October 1952", place: "Exampleville" },
];

/** A family saved before dates and places had a shape. */
async function family() {
  const swamp = inMemory([bulk, person, record] as Runs[]);
  const { of } = swamp;
  for (const id of ["ann", "abel", "ruth"]) {
    of("person", id).put("profile", "profile", {
      name: `${id} example`,
      variants: [],
      sex: "unknown",
      living: false,
      visibility: "shareable",
      events: id === "ruth" ? [] : OLD_EVENTS,
      story: "Kept",
    });
  }
  // One of each: a date, words that aren't one, blanks, none, and unread.
  const places = {
    will: { date: "27 April 1912", place: "Example County, Ohio" },
    deed: { date: "filed 3 May 1880", place: "Ohio; Iowa" },
    bible: { date: "", place: "" },
    stone: {},
    census: { date: "1880", place: "Exampleville, Ohio" },
  };
  for (const [name, where] of Object.entries(places)) {
    const saved = of("record", name);
    saved.put("citation", "citation", {
      title: `A ${name}`,
      form: "image",
      legibility: name === "bible" ? "clear_print" : "handwritten",
      visibility: "private",
      ...where,
      locator: "p. 1",
    });
    saved.put("scanInfo", "info-1.jpg", { file: "1.jpg", at: day(1) });
    if (name === "census") continue;
    for (const [i, reader] of ["a", "b"].entries()) {
      saved.put("reading", `reading-${reader}`, {
        reader,
        text: "Ann, daughter of Abel Example",
        blind: true,
        at: day(2 + i),
      });
    }
    if (name === "stone") continue;
    saved.put("settlement", "settlement", {
      by: "c",
      differences: "none",
      text: "Ann, daughter of Abel Example",
      at: day(4),
    });
  }
  of("record", "stone").put("dispute", "dispute", {
    by: "x",
    reason: "r",
    at: day(5),
  });
  const claim = (name: string, kind: string, object: string) => {
    const saved = of("claim", name);
    saved.put("proposal", "proposal", {
      statement: { kind, subject: "ann", object },
      reason: "r",
    });
    for (const [i, on] of ["will", "deed", "bible"].entries()) {
      saved.put("evidence", `evidence-${on}`, {
        record: on,
        effect: "supports",
        direct: true,
        informed: true,
        informant: "her father",
        says: "s",
        at: day(6 + i),
      });
    }
    saved.put("case", "case", {
      by: "judge",
      confidence: "probable",
      argument: "a",
      at: day(9),
    });
  };
  claim("signed", "father", "abel");
  claim("trial", "mother", "ruth");
  const load = () => loadFile(swamp.context("tree", "tree"));
  const plain = await load();
  // The owner signed one on this evidence, and a judge has voted on the other.
  const [signed, trial] = plain.claims;
  of("sign-off", "sign-off").put("decision", "decision-signed", {
    claim: "signed",
    from: "owner",
    decision: "approved",
    by: "owner",
    reason: "",
    basis: basisOf(signed, plain.records),
    at: day(10),
  });
  of("claim", "trial").put("verdict", "verdict-1", {
    by: "judge",
    model: "claude-opus-5-6",
    vote: "probable",
    argument: "a",
    weakestPoint: "w",
    searched: "s",
    leads: [],
    basis: evidenceNow(trial, plain.records),
    at: day(10),
  });
  return { ...swamp, load };
}

/** Everything that decides, or is shown to, someone judging or reading. */
function seen(file: File, records: Awaited<ReturnType<typeof family>>["find"]) {
  const data = (name: string) => records(`modelName == "${name}"`);
  const names = [...file.records.keys()];
  const around = { questions: [], searches: [], verdicts: [] };
  return {
    claims: file.claims,
    standings: file.records,
    bases: file.claims.map((c) => [
      basisOf(c, file.records),
      evidenceNow(c, file.records),
      votesOn(c, file.records).length,
    ]),
    reading: names.map((name) => [
      name,
      standingOf(data(name)),
      readersNeeded(data(name)),
      readingsLeft(data(name)),
      unreadSince(data(name)),
      currentReadings(data(name)),
      ([1, 2] as const).map((pass) =>
        shouldRead(data(name), `r${pass}`, pass, null, day(20))
      ),
    ]),
    toRead: worthReading(
      [],
      ["will"],
      new Map(names.map((name) => [name, data(name)])),
    ),
    review: reviewLists(file),
    packets: file.claims.flatMap((c) =>
      [true, false].map((forJudge) =>
        packet(file, c.name, around, new Map(), forJudge)
      )
    ),
    uncited: file.claims.map((c) => uncited(file, c)),
    view: buildView(
      file,
      buildTree(
        file,
        { proband: "ann", probands: [], recheckDays: 90 },
        day(9),
      ),
    ),
    pages: ["ann", "abel", "ruth"].map((id) => personPage(file, id)),
  };
}

Deno.test("the upgrade changes no basis, sign-off, trial, reading or page", async () => {
  const { load, run, find, of, ran, queries } = await family();
  const before = seen(await load(), find);
  assertEquals(before.claims.map((c) => c.status)[0], "signed_off");
  assertEquals(before.bases[1][2], 1);
  const others = () =>
    find("").filter((d) => !["profile", "citation"].includes(d.specName));
  const untouched = JSON.stringify(others());

  // Some at a time, until there are none left, and then it does nothing.
  const result = () => of("bulk", "bulk").get("result");
  const asked = queries.length;
  await run("bulk", "bulk", "upgrade", { most: 3, atOnce: 1 });
  assertEquals(result(), { saved: 3, failed: [], left: 4 });
  assertEquals(queries.length, asked + 2);
  assertEquals(seen(await load(), find), before);
  await run("bulk", "bulk", "upgrade", {});
  assertEquals(result(), { saved: 4, failed: [], left: 0 });
  const runs = ran.length;
  await run("bulk", "bulk", "upgrade", {});
  assertEquals([result(), ran.length], [
    { saved: 0, failed: [], left: 0 },
    runs,
  ]);
  const ruth = of("person", "ruth").get("profile")!;
  assertEquals(ruth.status, "deceased");
  assertEquals("living" in ruth || "visibility" in ruth, false);

  const will = of("record", "will").get("citation")!;
  assertEquals((will.date as { sort: string }).sort, "1912-04-27");
  assertEquals("date" in of("record", "bible").get("citation")!, false);
  const events = of("person", "ann").get("profile")!.events as {
    type: string;
  }[];
  assertEquals(events.map((e) => e.type), [
    "birth",
    "military",
    "residence",
    "death",
  ]);
  assertEquals(seen(await load(), find), before);
  assertEquals(
    JSON.stringify(others().filter((d) => d.specName !== "result")),
    untouched,
  );
});

Deno.test("what is new on a record or an event is no evidence either", async () => {
  const { load, find, of } = await family();
  const before = await load();
  const will = of("record", "will");
  will.put("citation", "citation", {
    ...will.get("citation"),
    category: "obituary",
    tags: ["photo"],
    summary: "Ann was the daughter of Ruth.",
  });
  will.put("mayBeAbout", "may-be-about", {
    people: ["ann", "ruth"],
    by: "somebody",
    at: day(19),
  });
  const ann = of("person", "ann");
  ann.put("profile", "profile", {
    ...ann.get("profile"),
    events: [...OLD_EVENTS, {
      type: "marriage",
      records: ["will"],
      participants: [{ person: "ruth", role: "mother" }],
    }],
  });
  const after = await load();
  assertEquals(before.claims[0].status, "signed_off");
  assertEquals(after.claims, before.claims);
  assertEquals(after.records, before.records);
  const { packets, bases, reading, toRead, uncited, review } = seen(
    after,
    find,
  );
  const was = seen(before, find);
  assertEquals({ packets, bases, reading, toRead, uncited, review }, {
    packets: was.packets,
    bases: was.bases,
    reading: was.reading,
    toRead: was.toRead,
    uncited: was.uncited,
    review: was.review,
  });
  // A new reading does change them, so these tests can tell.
  will.put("reading", "reading-c", {
    reader: "c",
    text: "x",
    blind: true,
    at: day(19),
  });
  const reread = await load();
  assertNotEquals(seen(reread, find).bases, was.bases);
  assertEquals(reread.claims[0].status === "signed_off", false);
});
