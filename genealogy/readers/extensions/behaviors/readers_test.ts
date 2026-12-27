import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { join } from "jsr:@std/path@1.1.2";
import { inMemory } from "../../../_shared/in_memory.ts";
import { behavior as claude, NOT_FOR_READERS } from "./reader_claude.ts";
import { behavior as codex, problemsIn } from "./reader_codex.ts";
import {
  askAntigravity,
  behavior as antigravity,
  straying,
} from "./reader_antigravity.ts";
import { z } from "npm:zod@4";

Deno.test("reader-claude delegates sealed Read-only run to @swamp/agent-runner", async () => {
  const seenCalls: Array<{ modelType: string; name: string; method: string }> =
    [];
  const agentRunner = {
    type: "@swamp/agent-runner",
    methods: {
      run: {
        arguments: z.looseObject({
          model: z.string(),
          provider: z.string(),
          workingDir: z.string(),
        }),
        execute: async (
          args: { model: string; provider: string; workingDir: string },
          ctx: {
            writeResource: (
              spec: string,
              name: string,
              data: Record<string, string | boolean>,
            ) => Promise<unknown>;
          },
        ) => {
          seenCalls.push({
            modelType: "@swamp/agent-runner",
            name: args.provider,
            method: args.model,
          });
          await ctx.writeResource("runResult", "run-1", {
            output: '{"transcription":"John Doe"}',
            capacityStop: false,
          });
        },
      },
    },
  };
  const swamp = inMemory([claude, agentRunner]);
  await swamp.run("@josh/genealogy/reader-claude", "r1", "read", {
    folder: "/tmp/scan-1",
    prompt: "Read this",
    schema: { type: "object" },
    model: "claude-sonnet-4",
    effort: "high",
    agentVersion: "2.1.0",
  });
  assertEquals(seenCalls.length, 1);
  assertEquals(swamp.of("@josh/genealogy/reader-claude", "r1").get("reading"), {
    output: '{"transcription":"John Doe"}',
    outOfUsage: false,
    sealed: true,
    at: swamp.of("@josh/genealogy/reader-claude", "r1").get("reading")?.at,
  });
});

Deno.test("reader-claude requires agentVersion when no default is set", async () => {
  const swamp = inMemory([claude]);
  await assertRejects(
    () =>
      swamp.run("@josh/genealogy/reader-claude", "r1", "read", {
        folder: "/tmp/scan-1",
        prompt: "Read this",
        schema: { type: "object" },
        model: "claude-sonnet-4",
      }),
    Error,
    "agentVersion",
  );
});

Deno.test("reader-codex parses error and turn.failed lines from Codex JSONL", () => {
  const out = [
    JSON.stringify({ type: "thread.started" }),
    JSON.stringify({ type: "error", message: "Usage limit reached" }),
    JSON.stringify({ type: "turn.failed", error: { message: "quota hit" } }),
    "not json",
  ].join("\n");
  assertEquals(problemsIn(out), "Usage limit reached\nquota hit");
});

Deno.test("reader-antigravity rejects stray tool calls and outside-folder paths", () => {
  const folder = "/tmp/scan-xyz";
  assertEquals(
    straying([
      {
        step_update: {
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/tmp/scan-xyz/page-1.png" } },
        },
      },
    ], folder),
    null,
  );
  assertEquals(
    straying([
      {
        step_update: {
          step_type: "tool",
          tool_name: "search_web",
          tool_info: { parameters: { query: "who is this" } },
        },
      },
    ], folder),
    "search_web",
  );
  assertEquals(
    straying([
      {
        step_update: {
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "/etc/passwd" } },
        },
      },
    ], folder),
    "read_file /etc/passwd",
  );
});

Deno.test("reader-antigravity askAntigravity succeeds on clean JSON stream and rejects straying", async () => {
  const folder = await Deno.makeTempDir();
  const okScript = join(folder, "ok.sh");
  const strayScript = join(folder, "stray.sh");
  try {
    await Deno.writeTextFile(
      okScript,
      `#!/bin/sh\necho '${
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            structured_output: { transcription: "Clean" },
          },
        })
      }'\n`,
    );
    await Deno.writeTextFile(
      strayScript,
      `#!/bin/sh\necho '${
        JSON.stringify({
          step_update: {
            step_type: "tool",
            tool_name: "web_search",
            tool_info: { parameters: {} },
          },
        })
      }'\n`,
    );
    const ok = await askAntigravity({
      folder,
      prompt: "Read",
      schema: { type: "object" },
      model: "gemini-2.5-pro",
      effort: "high",
      signal: new AbortController().signal,
      minutes: 1,
    }, ["/bin/sh", okScript]);
    assertEquals(ok, {
      output: '{"transcription":"Clean"}',
      outOfUsage: false,
    });
    await assertRejects(
      () =>
        askAntigravity({
          folder,
          prompt: "Read",
          schema: { type: "object" },
          model: "gemini-2.5-pro",
          effort: "high",
          signal: new AbortController().signal,
          minutes: 1,
        }, ["/bin/sh", strayScript]),
      Error,
      "looked past the scan: web_search",
    );
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test("reader behaviors declare distinct Swamp types and Claude blocks outside tools", () => {
  assertEquals(claude.type, "@josh/genealogy/reader-claude");
  assertEquals(codex.type, "@josh/genealogy/reader-codex");
  assertEquals(antigravity.type, "@josh/genealogy/reader-antigravity");
  assertEquals(
    ["Bash", "WebSearch", "mcp__*"].every((t) => NOT_FOR_READERS.includes(t)),
    true,
  );
});
