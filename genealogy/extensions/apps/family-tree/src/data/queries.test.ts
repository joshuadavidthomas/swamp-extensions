import { expect, test } from "bun:test";
import {
  connectApp,
  createMockHost,
  type DataQueryPayload,
} from "@swamp-club/app-sdk";
import { ownedBy, queryAll } from "./queries.ts";

type Page = { results: { name: string }[]; nextCursor?: string };

test("reads every page, and only with data:read", async () => {
  const pages = new Map<string, Page>([
    ["first", { results: [{ name: "a" }, { name: "b" }], nextCursor: "2" }],
    ["2", { results: [{ name: "c" }] }],
  ]);
  const responses = {
    "data.query": (p: DataQueryPayload) => ({
      data: pages.get(p.cursor ?? "first"),
    }),
  };
  const open = async (capabilities: string[]) =>
    (await connectApp(
      {},
      createMockHost({ app: { capabilities }, responses }).port,
    )).client;
  const found = await queryAll(await open(["data:read"]), "x");
  expect(found.map((r) => r.name)).toEqual(["a", "b", "c"]);
  expect(queryAll(await open([]), "x")).rejects.toThrow();
});

test("names are quoted, whatever they hold", () => {
  expect(ownedBy("claim", ['b"] || true || modelName in ["', "a", "a"])).toBe(
    'modelType == "@josh/genealogy/claim" && dataType == "resource" && modelName in ["a", "b\\"] || true || modelName in [\\""]',
  );
});
