// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { SeparatorTransportError } from "./errors.ts";
import {
  NETWORK_DENIED_PROFILE,
  readTimeOutput,
  runProcess,
  sandboxed,
} from "./process.ts";
import { TIME_BLOCK } from "./test_support.ts";

Deno.test("sandboxed denies the network and measures memory around the command", () => {
  assertEquals(sandboxed(["/bin/engine", "a b", "c"]), [
    "/usr/bin/sandbox-exec",
    "-p",
    "(version 1)(allow default)(deny network*)",
    "/usr/bin/time",
    "-l",
    "/bin/engine",
    "a b",
    "c",
  ]);
  assertEquals(NETWORK_DENIED_PROFILE.includes("(deny network*)"), true);
});

Deno.test("readTimeOutput reads the memory figures and removes the time block", () => {
  const stderr = `engine warning\n${TIME_BLOCK}\n`;
  assertEquals(readTimeOutput(stderr), {
    peakMemoryBytes: 8_937_653_976,
    maxResidentBytes: 618_987_520,
    stderr: "engine warning\n",
  });
  assertEquals(readTimeOutput("plain failure text"), {
    peakMemoryBytes: null,
    maxResidentBytes: null,
    stderr: "plain failure text",
  });
});

Deno.test("runProcess returns output and exit code, and passes the environment", async () => {
  const result = await runProcess({
    command: [
      "/bin/sh",
      "-c",
      'printf "%s" "$VOICE_TEST"; echo oops >&2; exit 3',
    ],
    env: { VOICE_TEST: "hello" },
    timeoutMs: 10_000,
    maxOutputBytes: 1_000,
  });
  assertEquals(result, { code: 3, stdout: "hello", stderr: "oops\n" });
});

Deno.test("runProcess kills a process that overruns its time", async () => {
  await assertRejects(
    () =>
      runProcess({
        command: ["/bin/sleep", "30"],
        timeoutMs: 1_000,
        maxOutputBytes: 1_000,
      }),
    SeparatorTransportError,
    "timed out",
  );
});

Deno.test("runProcess names a command it cannot start and stops runaway output", async () => {
  await assertRejects(
    () =>
      runProcess({
        command: ["/nonexistent/engine"],
        timeoutMs: 1_000,
        maxOutputBytes: 1_000,
      }),
    SeparatorTransportError,
    "Could not run /nonexistent/engine",
  );
  await assertRejects(
    () =>
      runProcess({
        command: ["/bin/sh", "-c", "yes | head -c 100000"],
        timeoutMs: 10_000,
        maxOutputBytes: 1_000,
      }),
    SeparatorTransportError,
    "exceeded",
  );
});
