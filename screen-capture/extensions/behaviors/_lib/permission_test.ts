// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import {
  DENIED_MESSAGE,
  evaluateScreenRecording,
  osascriptProbe,
  PREFLIGHT_SCRIPT,
} from "./permission.ts";

Deno.test("a granted probe passes", async () => {
  assertEquals(await evaluateScreenRecording(() => Promise.resolve(true)), {
    pass: true,
  });
});

Deno.test("a denied probe fails closed with the way to fix it", async () => {
  const outcome = await evaluateScreenRecording(() => Promise.resolve(false));
  assertEquals(outcome.pass, false);
  assertEquals(outcome.errors, [DENIED_MESSAGE]);
  assertEquals(
    DENIED_MESSAGE.includes("Screen & System Audio Recording"),
    true,
  );
});

Deno.test("a probe that cannot run fails closed and says why", async () => {
  const outcome = await evaluateScreenRecording(() =>
    Promise.reject(new Error("no osascript"))
  );
  assertEquals(outcome.pass, false);
  assertEquals(outcome.errors?.[0].includes("no osascript"), true);
});

Deno.test("the osascript probe reads granted and denied from the script's one word", async () => {
  const reply = (stdout: string) =>
    osascriptProbe({
      run: () => Promise.resolve({ code: 0, stdout, stderr: "" }),
    }, "/usr/bin/osascript");
  assertEquals(await reply("granted\n")(), true);
  assertEquals(await reply("denied\n")(), false);
  assertEquals(await reply("")(), false);
});

Deno.test("the probe asks without prompting: it only preflights", () => {
  assertEquals(
    PREFLIGHT_SCRIPT.includes("CGPreflightScreenCaptureAccess"),
    true,
  );
  assertEquals(
    PREFLIGHT_SCRIPT.includes("CGRequestScreenCaptureAccess"),
    false,
  );
});
