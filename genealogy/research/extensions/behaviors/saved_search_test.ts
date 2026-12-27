import { assertEquals } from "jsr:@std/assert@1.0.15";
import {
  judge,
  reusable,
  type SavedSearch,
} from "../../../_shared/saved_search.ts";

const saved = (over: Partial<SavedSearch> = {}): SavedSearch => ({
  fields: { text: "Example" },
  url: "https://example.org",
  by: "test",
  at: "2026-06-01T00:00:00Z",
  status: "complete",
  total: 0,
  hits: [],
  ...over,
});
const hit = (id: string) => ({ id, title: id, url: id, preview: "" });

Deno.test("reuses a finished search for six months, even an empty one", () => {
  assertEquals(reusable(saved(), new Date("2026-11-01")), true);
  assertEquals(reusable(saved(), new Date("2027-01-01")), false);
  assertEquals(reusable(null, new Date()), false);
});

Deno.test("never reuses a blocked, failed or partial search", () => {
  for (const status of ["blocked", "failed", "partial"] as const) {
    assertEquals(reusable(saved({ status }), new Date("2026-06-02")), false);
  }
});

Deno.test("a capped search is reused unless we now want more", () => {
  const hits = [{ ...hit("a"), isNew: true }, { ...hit("b"), isNew: true }];
  const capped = saved({ status: "partial", total: 900, hits });
  assertEquals(reusable(capped, new Date("2026-06-02"), 2), true);
  assertEquals(reusable(capped, new Date("2026-06-02"), 50), false);
});

Deno.test("a sign-in page is a block, not zero results", () => {
  const r = judge({ total: null, hits: [], text: "Please Sign In" }, null);
  assertEquals([r.status, r.total], ["blocked", null]);
});

Deno.test("a block keeps the results we already had", () => {
  const last = saved({ hits: [{ ...hit("a"), isNew: true }], total: 1 });
  const r = judge({ total: null, hits: [], text: "" }, last);
  assertEquals([r.status, r.hits.map((h) => h.id)], ["failed", ["a"]]);
});

Deno.test("counts repeats once and marks what is new", () => {
  const last = saved({ hits: [{ ...hit("a"), isNew: true }], total: 1 });
  const page = { total: 2, hits: [hit("a"), hit("a"), hit("b")], text: "" };
  const r = judge(page, last);
  assertEquals(r.status, "complete");
  assertEquals(r.hits.map((h) => h.isNew), [false, true]);
  assertEquals(judge({ ...page, total: 9 }, last).status, "partial");
});
