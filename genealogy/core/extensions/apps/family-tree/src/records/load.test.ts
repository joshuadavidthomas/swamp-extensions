import { expect, test } from "bun:test";
import { connectApp, createMockHost } from "@swamp-club/app-sdk";
import { type Kept, loadRows, RowKeeper } from "./load.ts";

type Query = { predicate: string; select: string; cursor?: string };

/** Answers for citations only, a page at a time. */
async function open(
  pages: () => unknown[][][],
  capabilities = ["data:read"],
) {
  const asked: Query[] = [];
  const { client } = await connectApp(
    {},
    createMockHost({
      app: { capabilities },
      responses: {
        "data.query": (query: Query) => {
          asked.push(query);
          const at = Number(query.cursor ?? 0);
          const all = query.predicate.includes('"citation"') ? pages() : [];
          return {
            data: {
              results: [],
              projected: { "shape": "list", rows: all[at] ?? [] },
              nextCursor: at + 1 < all.length ? `${at + 1}` : undefined,
            },
          };
        },
      },
    }).port,
  );
  return { client, asked };
}
const row = (owner: string, at: string, title = owner) => [
  owner,
  "citation",
  at,
  title,
];
const titles = (kept: Kept | null) =>
  [...kept!.citation.values()].map((r) => r.title);

test("the whole list is read a page at a time, and never a transcription", async () => {
  const { client, asked } = await open(() => [
    [row("a", "2026-01-01T00:00:00.000Z")],
    [row("b", "2026-01-02T00:00:00.000Z")],
  ]);
  expect(titles(await loadRows(client, null))).toEqual(["a", "b"]);
  const readings = asked.find((q) => q.predicate.includes('"reading"'))!;
  expect(readings.select).toContain("attributes.basis");
  expect(readings.select).not.toContain("differences");
  expect(readings.select).not.toContain("unclear");
  expect(asked.some((q) => q.select.includes("text"))).toBe(false);
});

test("after that, only what is new is asked for", async () => {
  let pages = [[
    row("a", "2026-01-01T00:00:00.000Z"),
    row("b", "2026-01-02T00:00:00.000Z"),
  ]];
  const { client, asked } = await open(() => pages);
  const seen: (string | null)[] = [];
  const keeper = new RowKeeper(client, (_, error) => seen.push(error));
  await keeper.refresh();
  expect(asked.every((q) => !q.predicate.includes("createdAt >"))).toBe(true);
  asked.length = 0;
  pages = [[row("b", "2026-01-03T00:00:00.000Z", "B"), row("c", "2026-01-03T00:00:00.000Z")]];
  // Two at once are one question, and one more for what came meanwhile.
  await Promise.all([keeper.refresh(), keeper.refresh()]);
  expect(asked.every((q) =>
    q.predicate.includes('createdAt > "2026-01-01T23:55:00.000Z"') ||
    q.predicate.includes('createdAt > "2026-01-02T23:55:00.000Z"')
  )).toBe(true);
  expect(titles(keeper.kept)).toEqual(["a", "B", "c"]);
  // Something deleted is only noticed by starting over.
  await keeper.refresh(true);
  expect(titles(keeper.kept)).toEqual(["B", "c"]);
  expect(seen.every((error) => error === null)).toBe(true);
});

test("a list that can't be read keeps what it had and says why", async () => {
  const { client } = await open(() => [], []);
  const seen: [Kept | null, string | null][] = [];
  const keeper = new RowKeeper(client, (...now) => seen.push(now));
  await keeper.refresh();
  expect(seen).toEqual([[null, expect.stringContaining("no capability")]]);
});

test("stopping a keeper drops in-flight updates", async () => {
  const { client } = await open(() => [[row("a", "2026-01-01T00:00:00.000Z")]]);
  let calls = 0;
  const keeper = new RowKeeper(client, () => {
    calls++;
  });
  const pending = keeper.refresh();
  keeper.stop();
  await pending;
  expect(calls).toBe(0);
  expect(keeper.kept).toBeNull();
});
