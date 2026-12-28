import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { join } from "jsr:@std/path@1.1.2";
import {
  askAntigravity,
  behavior as antigravity,
  straying,
} from "./antigravity.ts";

Deno.test("readers/antigravity declares its slash-scoped Swamp behavior type", () => {
  assertEquals(antigravity.type, "@josh/genealogy/readers/antigravity");
});

Deno.test("readers/antigravity rejects stray tool calls and outside-folder paths", () => {
  const folder = "/tmp/scan-xyz";
  const call = (tool_name: string, parameters: Record<string, string>) => [{
    step_update: {
      step_type: "tool",
      tool_name,
      tool_info: { parameters },
    },
  }];
  assertEquals(
    straying(call("read_file", { Path: "/tmp/scan-xyz/page-1.png" }), folder),
    null,
  );
  assertEquals(
    straying(call("search_web", { query: "who is this" }), folder),
    "search_web",
  );
  assertEquals(
    straying(call("read_file", { Path: "/etc/passwd" }), folder),
    "read_file /etc/passwd",
  );
  assertEquals(
    straying(call("read_file", { Path: "../secret.txt" }), folder),
    "read_file ../secret.txt",
  );
  assertEquals(
    straying(call("read_file", { Path: "sub/../../secret.txt" }), folder),
    "read_file sub/../../secret.txt",
  );
  assertEquals(
    straying(
      call("read_file", { Path: "/tmp/scan-xyz/page-1.png" }),
      `${folder}/`,
    ),
    null,
  );
  assertEquals(
    straying(
      call("read_file", { Path: "/tmp/scan-xyz-2/page-1.png" }),
      `${folder}/`,
    ),
    "read_file /tmp/scan-xyz-2/page-1.png",
  );
});

Deno.test("readers/antigravity succeeds on clean output and rejects stray tool usage", async () => {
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
