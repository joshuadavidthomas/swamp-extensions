// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import type { CliResult } from "./_lib/cli.ts";
import { NotifyCommandError, NotifyTransportError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./macos_notify.ts";

const { methods, resources } = behavior;

const ok: CliResult = { code: 0, stdout: "", stderr: "" };

Deno.test("send runs osascript with the text as argv and records what was sent", async () => {
  const { ctx, requests, written } = setup([ok]);
  await methods.send.execute(
    methods.send.arguments.parse({
      title: "Build finished",
      message: "All checks passed",
      subtitle: "meeting-123",
      sound: "Glass",
    }),
    ctx,
  );
  assertEquals(requests.length, 1);
  assertEquals(requests[0].bin, "/usr/bin/osascript");
  assertEquals(requests[0].timeoutMs, 15_000);
  assertEquals(requests[0].args, [
    "-e",
    "on run argv",
    "-e",
    "display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv) sound name (item 4 of argv)",
    "-e",
    "end run",
    "Build finished",
    "All checks passed",
    "meeting-123",
    "Glass",
  ]);
  const [{ name, specName, data }] = written();
  assertEquals([name, specName], ["notification", "notification"]);
  const stored = resources.notification.schema.parse(data);
  assertEquals(
    [stored.title, stored.message, stored.subtitle, stored.sound],
    ["Build finished", "All checks passed", "meeting-123", "Glass"],
  );
  assertEquals(stored.sentAt, stored.updatedAt);
});

Deno.test("send without subtitle or sound records nulls and keeps argv positions", async () => {
  const { ctx, requests, written } = setup([ok]);
  await methods.send.execute(
    methods.send.arguments.parse({ title: "T", message: "M" }),
    ctx,
  );
  assertEquals(requests[0].args.slice(6), ["T", "M", "", ""]);
  const stored = resources.notification.schema.parse(written()[0].data);
  assertEquals([stored.subtitle, stored.sound], [null, null]);
});

Deno.test("send writes notification-<key> when key is given", async () => {
  const { ctx, written } = setup([ok]);
  await methods.send.execute(
    methods.send.arguments.parse({
      title: "T",
      message: "M",
      key: "ask-123",
    }),
    ctx,
  );
  assertEquals(written()[0].name, "notification-ask-123");
  assertEquals(
    methods.send.arguments.safeParse({
      title: "T",
      message: "M",
      key: "../bad",
    })
      .success,
    false,
  );
});

Deno.test("send passes quotes, backslashes, newlines, and non-ASCII verbatim as single argv entries", async () => {
  const { ctx, requests, written } = setup([ok]);
  const title = `He said "hi" 🎉`;
  const message = "back\\slash\nsecond line — ünïcödé";
  await methods.send.execute(
    methods.send.arguments.parse({ title, message }),
    ctx,
  );
  assertEquals(requests[0].args[6], title);
  assertEquals(requests[0].args[7], message);
  for (
    const line of [
      requests[0].args[1],
      requests[0].args[3],
      requests[0].args[5],
    ]
  ) {
    assertEquals(line.includes("🎉"), false);
    assertEquals(line.includes("second line"), false);
  }
  const stored = resources.notification.schema.parse(written()[0].data);
  assertEquals([stored.title, stored.message], [title, message]);
});

Deno.test("send stores nothing when osascript fails", async () => {
  const refused = setup([{ code: 1, stdout: "", stderr: "syntax error" }]);
  await assertRejects(
    () =>
      methods.send.execute(
        methods.send.arguments.parse({ title: "T", message: "M" }),
        refused.ctx,
      ),
    NotifyCommandError,
    "exit 1",
  );
  assertEquals(refused.written(), []);
});

Deno.test("send stores nothing when osascript cannot be run", async () => {
  const { ctx, written } = setup([]);
  ctx.osascriptRunner = () => {
    throw new NotifyTransportError("Could not run /usr/bin/osascript.");
  };
  await assertRejects(
    () =>
      methods.send.execute(
        methods.send.arguments.parse({ title: "T", message: "M" }),
        ctx,
      ),
    NotifyTransportError,
    "Could not run",
  );
  assertEquals(written(), []);
});

Deno.test("send refuses an empty title or message", () => {
  assertEquals(
    methods.send.arguments.safeParse({ title: " ", message: "M" }).success,
    false,
  );
  assertEquals(
    methods.send.arguments.safeParse({ title: "T", message: "" }).success,
    false,
  );
  assertEquals(methods.send.arguments.safeParse({ title: "T" }).success, false);
});

Deno.test("send honors a configured binary and timeout", async () => {
  const { ctx, requests } = setup([ok], {
    globals: { binary: "/opt/osascript", timeoutMs: 2_000 },
  });
  await methods.send.execute(
    methods.send.arguments.parse({ title: "T", message: "M" }),
    ctx,
  );
  assertEquals([requests[0].bin, requests[0].timeoutMs], [
    "/opt/osascript",
    2_000,
  ]);
});
