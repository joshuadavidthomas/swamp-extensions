// SPDX-License-Identifier: MIT
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.14";
import { osascriptArgs } from "./notify.ts";

Deno.test("osascriptArgs passes title and message as argv to a fixed handler", () => {
  assertEquals(
    osascriptArgs({ title: "Build finished", message: "All checks passed" }),
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "Build finished",
      "All checks passed",
      "",
      "",
    ],
  );
});

Deno.test("osascriptArgs adds subtitle and sound clauses only when given", () => {
  assertEquals(
    osascriptArgs({ title: "T", message: "M", subtitle: "meeting-1" })[3],
    "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)",
  );
  assertEquals(
    osascriptArgs({ title: "T", message: "M", sound: "Glass" })[3],
    "display notification (item 2 of argv) with title (item 1 of argv) sound name (item 4 of argv)",
  );
  assertEquals(
    osascriptArgs({
      title: "T",
      message: "M",
      subtitle: "S",
      sound: "Glass",
    })[3],
    "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv) sound name (item 4 of argv)",
  );
  // Empty strings count as omitted, but keep their argv positions.
  const args = osascriptArgs({
    title: "T",
    message: "M",
    subtitle: "",
    sound: "",
  });
  assertEquals(args.slice(6), ["T", "M", "", ""]);
  assertEquals(args[3].includes("subtitle"), false);
});

Deno.test("osascriptArgs never interpolates caller text into the script lines", () => {
  const hostile = [
    `He said "hi"`,
    "back\\slash and \\n literal",
    "line one\nline two",
    `"; do shell script "evil`,
    "Emoji 🎉 and ünïcödé — dash",
    'display notification "pwned"',
  ];
  for (const text of hostile) {
    const args = osascriptArgs({
      title: text,
      message: text,
      subtitle: text,
      sound: text,
    });
    const scriptLines = [args[1], args[3], args[5]];
    for (const line of scriptLines) {
      assertEquals(
        line.includes(text),
        false,
        `script line leaked caller text: ${line}`,
      );
    }
    assertEquals(args.slice(6), [text, text, text, text]);
  }
});

Deno.test("the message is not smuggled into a -e line by a newline", () => {
  const args = osascriptArgs({ title: "T", message: 'a\n-e\n"evil"' });
  assertEquals(args.filter((arg) => arg === "-e").length, 3);
  assertStringIncludes(args[7], "\n-e\n");
});
