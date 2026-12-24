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
        { page: "records", person: null },
        { page: "records", person: null, record: "will-1820" },
        { page: "records", person: null, record: "a will/%" },
      ] as const
    ) {
      const whole = { record: null, ...route, root };
      expect(readPath(pathOf(whole))).toEqual(whole);
    }
  }
  for (const path of ["/nonsense", "/from", "/from/"]) {
    expect(readPath(path)).toEqual({
      page: "tree",
      person: null,
      record: null,
      root: null,
    });
  }
});

test("addresses from before a tree could start from anyone still open", () => {
  const was = { person: null, record: null, root: null };
  expect(readPath("/")).toEqual({ ...was, page: "tree" });
  expect(readPath("/review")).toEqual({ ...was, page: "review" });
  expect(readPath("/people/from")).toEqual({
    ...was,
    page: "tree",
    person: "from",
  });
  expect(readPath("/outline/people/ann")).toEqual({
    ...was,
    page: "outline",
    person: "ann",
  });
  expect(pathOf({ ...was, page: "tree" })).toBe("/");
});
