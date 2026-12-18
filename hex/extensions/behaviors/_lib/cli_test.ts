// SPDX-License-Identifier: MIT
import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.6.7";
import {
  assertSuccess,
  type CliRequest,
  type CliResult,
  parseJson,
  runCli,
  runHex,
} from "./cli.ts";
import { HexCommandError, HexTransportError } from "./errors.ts";
import type { JsonValue } from "./schemas.ts";

const ok = (
  value: JsonValue,
  extra: Partial<CliResult> = {},
): CliResult => {
  const text = z.string().safeParse(value);
  return {
    code: 0,
    stdout: text.success ? text.data : JSON.stringify(value),
    stderr: "",
    ...extra,
  };
};

const shell = (script: string, extra: Partial<CliRequest> = {}) =>
  runCli({
    bin: "/bin/sh",
    args: ["-c", script],
    timeoutMs: 5_000,
    maxOutputBytes: 1_000,
    ...extra,
  });

Deno.test("a process returns its output and exit code", async () => {
  const result = await shell("echo hello; echo problem >&2; exit 2");
  assertEquals(result, { code: 2, stdout: "hello\n", stderr: "problem\n" });
});

Deno.test("a slow process is killed", async () => {
  await assertRejects(
    () => shell("exec sleep 30", { timeoutMs: 100 }),
    HexTransportError,
    "timed out after 100 ms",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
});

Deno.test("too much output stops the process", async () => {
  await assertRejects(
    () => shell("exec yes"),
    HexTransportError,
    "exceeded 1000 bytes",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
});

Deno.test("a missing executable is explained", async () => {
  await assertRejects(
    () => shell("", { bin: "/nonexistent/hex" }),
    HexTransportError,
    "set binary",
  );
});

Deno.test("command failures name the exit code and detail", async () => {
  const exited = await shell("echo 'no listener' >&2; exit 3");
  assertEquals(
    (() => {
      try {
        assertSuccess("hex status", exited);
      } catch (error) {
        return error;
      }
    })() instanceof HexCommandError,
    true,
  );
  try {
    assertSuccess("hex status", exited);
  } catch (error) {
    assertEquals((error as HexCommandError).code, 3);
    assertEquals(
      (error as HexCommandError).message.includes("isn't running"),
      true,
    );
    assertEquals(
      (error as HexCommandError).message.includes("no listener"),
      true,
    );
  }
  let usage: HexCommandError | undefined;
  try {
    assertSuccess("hex settings get", {
      code: 2,
      stdout: "",
      stderr: "missing key",
    });
  } catch (error) {
    usage = error as HexCommandError;
  }
  assertEquals(usage?.message.includes("arguments"), true);
});

Deno.test("JSON output is validated", () => {
  const schema = z.object({ version: z.number() });
  assertEquals(parseJson("hex status", ok({ version: 6 }), schema), {
    version: 6,
  });
  assertThrows(
    () => parseJson("hex status", ok("not json"), schema),
    HexTransportError,
    "did not print JSON",
  );
  assertThrows(
    () => parseJson("hex status", ok({ version: "x" }), schema),
    HexTransportError,
    "unexpected result",
  );
});

Deno.test("runHex passes the configured options and arguments", async () => {
  const requests: CliRequest[] = [];
  const result = await runHex({
    binary: "/Applications/Hex.app/Contents/MacOS/hex",
    timeoutMs: 300_000,
    maxOutputBytes: 65_536,
    run: (request) => {
      requests.push(request);
      return Promise.resolve(ok({ version: 1 }));
    },
  }, ["meetings", "list", "--json"]);
  assertEquals(result.code, 0);
  assertEquals(requests, [{
    bin: "/Applications/Hex.app/Contents/MacOS/hex",
    args: ["meetings", "list", "--json"],
    timeoutMs: 300_000,
    maxOutputBytes: 65_536,
    signal: undefined,
  }]);
});
