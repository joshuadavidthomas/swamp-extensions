/** A download somebody is paying for is never held up by a date or an ID. */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { z } from "npm:zod@4";
import { inMemory, type Runs } from "../../../_shared/in_memory.ts";
import type { JsonRecord } from "../../../_shared/runtime.ts";
import { behavior as desk } from "./desk.ts";
import { behavior as fold3 } from "../../../archives/fold3/extensions/behaviors/fold3.ts";
import { behavior as locNewspapers } from "../../../archives/loc-newspapers/extensions/behaviors/loc_newspapers.ts";
import { behavior as queue } from "./queue.ts";
import { behavior as record } from "../../../core/extensions/behaviors/record.ts";
import { behavior as runner } from "./runner.ts";

/** Fold3 without a browser. Everything around it is the real thing. */
const site: Runs = {
  type: fold3.type,
  methods: {
    download: {
      arguments: fold3.methods.download.arguments,
      execute: async ({ id }, context) => {
        const jpg = new Uint8Array([0xff, 0xd8, 0xff, Number(id)]);
        await context.createFileWriter("scan", `scan-${id}`).writeAll(jpg);
        await context.writeResource("download", `download-${id}`, {
          id,
          url: `https://fold3.example/${id}`,
          status: "downloaded",
        });
      },
    },
  },
};
const swamp = () => {
  const s = inMemory(
    [site, desk, queue, record, runner, locNewspapers] as Runs[],
  );
  s.of("desk", "desk").put("settings", "settings", {
    sites: ["fold3", "loc-newspapers", "web-archive"],
  });
  return s;
};

const ODD = [
  ["1913 or 1915", "Ohio; Iowa", "phrase", []],
  ["31 June 1901", "?", "phrase", []],
  ["undated stone", "Exampleville, Ohio", "phrase", ["Exampleville", "Ohio"]],
  ["27 April 1912", "Ohio", "exact", ["Ohio"]],
] as const;

Deno.test("a queued download is stored whatever its date, place and people say", async () => {
  const { of, run, ran, find } = swamp();
  await run("queue", "queue", "add", {
    by: "agent",
    jobs: ODD.map(([date, place], i) => ({
      site: "fold3",
      method: "download",
      arguments: { id: String(i + 1) },
      fileAs: {
        record: `page-${i + 1}`,
        title: "A page",
        date,
        place,
        mayBeAbout: ["nobody-on-file"],
      },
    })),
  });
  // Downloads are spaced out, so take each when its turn comes.
  await run("runner", "runner-fold3", "work", { minutes: 1 });
  await run("desk", "desk", "run_errands", {});
  assertEquals(
    find(`specName == "filing"`).map((f) => f.attributes.error),
    ODD.map(() => null),
  );
  for (const [i, [date, place, kind, parts]] of ODD.entries()) {
    const page = of("record", `page-${i + 1}`);
    const cited = page.get("citation") as Record<string, {
      raw: string;
      kind: string;
      parts: string[];
    }>;
    assertEquals([cited.date.raw, cited.date.kind], [date, kind]);
    assertEquals([cited.place.raw, cited.place.parts], [place, [...parts]]);
    assertEquals(page.get("may-be-about")?.people, ["nobody-on-file"]);
    assertEquals(
      z.string().safeParse(page.get(`info-fold3-${i + 1}.jpg`)?.sha256).success,
      true,
    );
  }
  // It is done with. Another round files nothing twice.
  const before = ran.length;
  await run("desk", "desk", "run_errands", {});
  assertEquals(ran.length, before);
});

Deno.test("a job queued before dates had a shape is still filed", async () => {
  const { of, run } = swamp();
  of("queue", "queue").put("job", "job-old", {
    id: "old",
    site: "fold3",
    method: "download",
    arguments: { id: "7", by: "agent" },
    questions: [],
    fileAs: {
      record: "old-page",
      title: "A page",
      date: "1913 or 1915",
      place: "",
      legibility: "clear_print",
      visibility: "private",
    },
    urgent: false,
    by: "agent",
    at: "2026-01-01T00:00:00Z",
  });
  await run("runner", "runner-fold3", "work", {});
  await run("desk", "desk", "run_errands", {});
  const page = of("record", "old-page");
  const { date, ...rest } = page.get("citation")!;
  assertEquals((date as { raw: string }).raw, "1913 or 1915");
  assertEquals("place" in rest, false);
  assertEquals(page.get("info-fold3-7.jpg") !== null, true);
});

Deno.test("a search keeps a hit whose date can't be read", async () => {
  const { of, run, find } = swamp();
  const { fetch } = globalThis;
  const hit = (date: string, i: number) => ({
    title: "The Example Times",
    id: `http://www.loc.gov/item/${i}/`,
    date,
  });
  globalThis.fetch = () =>
    Promise.resolve(Response.json({
      pagination: { of: 3 },
      results: ["1901-13-99", "", "1901-05-02"].map(hit),
    }));
  try {
    await run("queue", "queue", "add", {
      by: "agent",
      jobs: [{
        site: "loc-newspapers",
        method: "search",
        arguments: { text: "Example" },
      }],
    });
    await run("runner", "runner-loc-newspapers", "work", {});
  } finally {
    globalThis.fetch = fetch;
  }
  const [state] = find(`specName == "state"`).map((d) => d.attributes);
  assertEquals([state.status, state.note], ["done", "complete: 3 of 3 saved"]);
  const { hits } = of(
    "@josh/genealogy/archives/loc-newspapers",
    "loc-newspapers",
  )
    .get(String(state.result)) as {
      hits: { date?: { raw: string; kind: string } }[];
    };
  assertEquals(hits.map((h) => h.date && [h.date.raw, h.date.kind]), [
    ["1901-13-99", "phrase"],
    undefined,
    ["1901-05-02", "exact"],
  ]);
});

Deno.test("somebody who cites a record by hand is told instead", async () => {
  const { of, run } = swamp();
  const cite = (over: JsonRecord) =>
    run("record", "will", "cite", { title: "A will", form: "image", ...over });
  await assertRejects(() => cite({ date: "1913 or 1915" }), Error, "phrase");
  assertEquals(of("record", "will").get("citation"), null);
  await cite({ date: { raw: "1913 or 1915", kind: "phrase" } });
  assertEquals(of("record", "will").get("citation") !== null, true);
});
