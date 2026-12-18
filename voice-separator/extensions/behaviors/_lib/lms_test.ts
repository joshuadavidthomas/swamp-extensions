// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { SeparatorTransportError } from "./errors.ts";
import { loadedModels, policyViolations } from "./lms.ts";
import type { ProcessRunner } from "./process.ts";

const reply = (stdout: string, code = 0): ProcessRunner => (request) => {
  assertEquals(request.command.slice(1), ["ps", "--json"]);
  return Promise.resolve({ code, stdout, stderr: "boom" });
};

const idle = { identifier: "a", status: "idle", queued: 0 };
const busy = { identifier: "b", status: "generating", queued: 0 };
const queued = { identifier: "c", status: "idle", queued: 2 };

Deno.test("no loaded model satisfies both policies", () => {
  assertEquals(policyViolations("idle", []), []);
  assertEquals(policyViolations("unloaded", []), []);
});

Deno.test("idle policy allows idle models and refuses generating, queued, or unreported ones", () => {
  assertEquals(policyViolations("idle", [idle]), []);
  assertEquals(policyViolations("idle", [busy]), [
    "b is generating; it must be idle.",
  ]);
  assertEquals(policyViolations("idle", [queued]), [
    "c has 2 queued request(s).",
  ]);
  assertEquals(
    policyViolations("idle", [{ identifier: "d" }]).length,
    1,
  );
  assertEquals(
    policyViolations("idle", [{
      modelKey: "key-only",
      status: "processingPrompt",
    }]),
    ["key-only is processingPrompt; it must be idle."],
  );
});

Deno.test("unloaded policy refuses any loaded model, even an idle one", () => {
  assertEquals(
    policyViolations("unloaded", [idle, busy]).length,
    2,
  );
});

Deno.test("loadedModels parses lms ps --json and tolerates extra fields", async () => {
  const models = await loadedModels(
    "/lms",
    reply(JSON.stringify([{ ...idle, contextLength: 4096, vision: false }])),
  );
  assertEquals(models, [{ ...idle, contextLength: 4096, vision: false }]);
  assertEquals(await loadedModels("/lms", reply("[]")), []);
});

Deno.test("loadedModels fails on a nonzero exit, non-JSON, and an unexpected shape", async () => {
  await assertRejects(
    () => loadedModels("/lms", reply("", 1)),
    SeparatorTransportError,
    "exit 1",
  );
  await assertRejects(
    () => loadedModels("/lms", reply("not json")),
    SeparatorTransportError,
    "did not print JSON",
  );
  await assertRejects(
    () => loadedModels("/lms", reply('{"models":[]}')),
    SeparatorTransportError,
    "unexpected result",
  );
});
