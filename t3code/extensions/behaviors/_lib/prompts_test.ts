// SPDX-License-Identifier: MIT
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./errors.ts";
import {
  buildPrompt,
  buildReviewSchema,
  MAX_PROMPT_CHARS,
  slugify,
  substitute,
  titleFrom,
} from "./prompts.ts";

const read = (path: string) => Promise.resolve(`contents of ${path}`);

Deno.test("variables are replaced once and never expanded again", () => {
  const variables = { a: "{{b}}", b: 2, ok: true };
  assertEquals(substitute("{{a}} {{ b }} {{ok}}", variables), "{{b}} 2 true");
});

Deno.test("text without variables is left alone", () => {
  assertEquals(substitute("{{ jinja }}"), "{{ jinja }}");
});

Deno.test("a placeholder without a value fails, even for inherited names", () => {
  assertThrows(() => substitute("{{toString}}", {}), T3CodeError, "toString");
});

Deno.test("template files, attached files, and notes are combined", async () => {
  const prompt = await buildPrompt(
    {
      promptFile: "review.md",
      files: ["/abs/a.ts"],
      extraNotes: "Be brief.",
    },
    "/repo",
    read,
  );
  assertEquals(
    prompt,
    "contents of /repo/review.md\n\n## File: /abs/a.ts\n\n```\ncontents of /abs/a.ts\n```\n\n## Notes\n\nBe brief.",
  );
});

Deno.test("file fences are longer than any inside the file", async () => {
  const prompt = await buildPrompt(
    { prompt: "Read.", files: ["a.md"] },
    "/repo",
    () => Promise.resolve("````\nx\n````"),
  );
  assertEquals(prompt.includes("`````\n````\nx\n````\n`````"), true);
});

Deno.test("exactly one template is required, and it must fit", async () => {
  const build = (input: Parameters<typeof buildPrompt>[0]) => () =>
    buildPrompt(input, "/repo", read);
  await assertRejects(build({}), T3CodeError, "exactly one");
  await assertRejects(
    build({ prompt: "a", promptFile: "b" }),
    T3CodeError,
    "exactly one",
  );
  await assertRejects(build({ prompt: "  " }), T3CodeError, "empty");
  await assertRejects(
    build({ prompt: "x".repeat(MAX_PROMPT_CHARS + 1) }),
    T3CodeError,
    "accepts 120000",
  );
});

Deno.test("names are safe for storage", () => {
  assertEquals(
    slugify("Café: Ünit/Tests!"),
    "cafe-unit-tests",
  );
  assertEquals(slugify("a".repeat(64)), "a".repeat(64));
  assertMatch(slugify("***"), /^untitled-[0-9a-f]{8}$/);
});

Deno.test("names that are cut short or lose letters do not collide", () => {
  const long = "a".repeat(80);
  const groups = [
    [long, `${long}b`, `${long}c`],
    ["テスト", "レビュー", "***", "🚀"],
    ["fix テスト", "fix レビュー", "fix"],
  ];
  for (const names of groups) {
    const slugs = names.map((name) => slugify(name));
    assertEquals(new Set(slugs).size, names.length, slugs.join(", "));
    assertEquals(slugs, names.map((name) => slugify(name)));
    for (const slug of slugs) assertMatch(slug, /^[a-z0-9-]{1,64}$/);
  }
  assertEquals(slugify(long, 64).length, 64);
  assertEquals(slugify(`${"a".repeat(54)} ${long}`).includes("--"), false);
  assertEquals(slugify("x".repeat(200), 128).length, 128);
});

Deno.test("titles come from the first line", () => {
  assertEquals(titleFrom("\n Fix it \nDetails"), "Fix it");
  assertEquals(titleFrom("x".repeat(100)).length, 80);
});

Deno.test("the review schema requires every field", () => {
  const schema = buildReviewSchema();
  assertEquals(schema.required, ["verdict", "summary", "findings"]);
  assertEquals("$schema" in schema, false);
});
