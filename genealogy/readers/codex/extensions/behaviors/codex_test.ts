import { assertEquals } from "jsr:@std/assert@1.0.15";
import { behavior as codex, problemsIn } from "./codex.ts";

Deno.test("readers/codex declares its slash-scoped Swamp behavior type", () => {
  assertEquals(codex.type, "@josh/genealogy/readers/codex");
});

Deno.test("readers/codex extracts error and turn.failed messages from JSONL output", () => {
  const out = [
    JSON.stringify({ type: "thread.started" }),
    JSON.stringify({ type: "error" }),
    JSON.stringify({ type: "error", message: "Usage limit reached" }),
    JSON.stringify({ type: "turn.failed", error: {} }),
    JSON.stringify({ type: "turn.failed", error: { message: "quota hit" } }),
    "not json",
  ].join("\n");
  assertEquals(problemsIn(out), "Usage limit reached\nquota hit");
});
