import { expect, test } from "bun:test";
import { pathOf, readPath } from "./routes.ts";

test("every view has an address that leads back to it", () => {
  for (
    const route of [
      { page: "tree", person: null },
      { page: "tree", person: "ann-example" },
      { page: "tree", person: "ann & co/%" },
      { page: "outline", person: null },
      { page: "outline", person: "ann-example" },
      { page: "review", person: null },
    ] as const
  ) expect(readPath(pathOf(route))).toEqual(route);
  expect(readPath("/nonsense")).toEqual({ page: "tree", person: null });
});
