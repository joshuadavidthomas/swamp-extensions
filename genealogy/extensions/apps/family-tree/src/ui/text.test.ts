import { expect, test } from "bun:test";
import { person } from "../testing.ts";
import { lifespan } from "./text.ts";

test("a year is only called certain when the date is", () => {
  const born = (date: string) =>
    lifespan(person("a", { born: { type: "birth", date } }));
  for (
    const date of ["about 1820", "abt. 1820", "c. 1820", "c.1820", "bef 1820", "by 1820", "1820?", "1820 or 1822"]
  ) expect([date, born(date)]).toEqual([date, "c. 1820–?"]);
  for (const date of ["1820", "2 October 1820", "1820-10-02"]) {
    expect(born(date)).toBe("1820–?");
  }
});
