// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { runCli } from "./cli.ts";
import { NotifyTransportError } from "./errors.ts";

const base = { timeoutMs: 5_000, maxOutputBytes: 1_048_576 };

Deno.test("runCli runs a real command and captures its output", async () => {
  const ok = await runCli({ bin: "/usr/bin/true", args: [], ...base });
  assertEquals(ok.code, 0);
  const failed = await runCli({ bin: "/usr/bin/false", args: [], ...base });
  assertEquals(failed.code, 1);
});

Deno.test("runCli fails cleanly when the binary does not exist", async () => {
  await assertRejects(
    () => runCli({ bin: "/nonexistent/osascript", args: [], ...base }),
    NotifyTransportError,
    "Could not run /nonexistent/osascript",
  );
});

Deno.test("runCli times out instead of waiting for a stuck command", async () => {
  await assertRejects(
    () =>
      runCli({
        bin: "/bin/sleep",
        args: ["30"],
        timeoutMs: 100,
        maxOutputBytes: 1_048_576,
      }),
    NotifyTransportError,
    "timed out after 100 ms",
  );
});
