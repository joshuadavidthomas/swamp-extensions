import { expect, test } from "bun:test";
import { pathOf, readPath } from "./routes.ts";

test("every view has an address that leads back to it", () => {
  for (const root of [null, "ann-example", "ann & co/%"]) {
    for (
      const route of [
        { page: "tree", person: null },
        { page: "tree", person: "ann-example" },
        { page: "tree", person: "ann & co/%" },
        { page: "outline", person: null },
        { page: "outline", person: "ann-example" },
        { page: "review", person: null },
        { page: "corrections", person: null },
      ] as const
    ) {
      const whole = { ...route, root };
      expect(readPath(pathOf(whole))).toEqual(whole);
    }
  }
  for (const path of ["/nonsense", "/from", "/from/"]) {
    expect(readPath(path)).toEqual({ page: "tree", person: null, root: null });
  }
});

test("addresses from before a tree could start from anyone still open", () => {
  const was = { person: null, root: null };
  expect(readPath("/")).toEqual({ ...was, page: "tree" });
  expect(readPath("/review")).toEqual({ ...was, page: "review" });
  expect(readPath("/people/from")).toEqual({
    page: "tree",
    person: "from",
    root: null,
  });
  expect(readPath("/outline/people/ann")).toEqual({
    page: "outline",
    person: "ann",
    root: null,
  });
  expect(pathOf({ page: "tree", person: null, root: null })).toBe("/");
});
