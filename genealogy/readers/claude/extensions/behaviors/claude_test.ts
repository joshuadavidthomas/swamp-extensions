import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { z } from "npm:zod@4";
import { inMemory } from "../../../../_shared/in_memory.ts";
import { agentNameFor, behavior as claude, NOT_FOR_READERS } from "./claude.ts";

Deno.test("readers/claude delegates a sealed Read-only run to @swamp/agent-runner", async () => {
  const seenCalls: Array<{
    provider: string;
    model: string;
    allowedTools: string[];
  }> = [];
  const agentRunner = {
    type: "@swamp/agent-runner",
    methods: {
      run: {
        arguments: z.looseObject({
          model: z.string(),
          provider: z.string(),
          workingDir: z.string(),
          providerConfig: z.object({
            claude: z.object({
              allowedTools: z.array(z.string()),
              disallowedTools: z.array(z.string()),
            }),
          }),
        }),
        execute: async (
          args: {
            model: string;
            provider: string;
            providerConfig: {
              claude: { allowedTools: string[]; disallowedTools: string[] };
            };
          },
          ctx: {
            writeResource: (
              spec: string,
              name: string,
              data: Record<string, string | boolean>,
            ) => Promise<unknown>;
          },
        ) => {
          seenCalls.push({
            provider: args.provider,
            model: args.model,
            allowedTools: args.providerConfig.claude.allowedTools,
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
  await swamp.run("@josh/genealogy/readers/claude", "r1", "read", {
    folder: "/tmp/scan-1",
    prompt: "Read this",
    schema: { type: "object" },
    model: "claude-sonnet-4",
    effort: "high",
    agentVersion: "2.1.0",
  });
  assertEquals(seenCalls, [{
    provider: "claude",
    model: "claude-sonnet-4",
    allowedTools: ["Read"],
  }]);
  const saved = swamp.of("@josh/genealogy/readers/claude", "r1").get("reading");
  assertEquals(saved?.output, '{"transcription":"John Doe"}');
  assertEquals(saved?.outOfUsage, false);
  assertEquals(saved?.sealed, true);
  assertEquals(
    ["Bash", "WebSearch", "mcp__*"].every((t) => NOT_FOR_READERS.includes(t)),
    true,
  );
});

Deno.test("readers/claude passes timeLimitMinutes and falls back when older agent-runner rejects it", async () => {
  const seenTimeLimits: Array<number | undefined> = [];
  const legacyRunner = {
    type: "@swamp/agent-runner",
    methods: {
      run: {
        arguments: z.looseObject({
          model: z.string(),
          timeLimitMinutes: z.number().optional(),
        }),
        execute: async (
          args: { timeLimitMinutes?: number },
          ctx: {
            writeResource: (
              spec: string,
              name: string,
              data: Record<string, string | boolean>,
            ) => Promise<unknown>;
          },
        ) => {
          seenTimeLimits.push(args.timeLimitMinutes);
          if (args.timeLimitMinutes !== undefined) {
            throw new Error(
              "Unknown argument(s): timeLimitMinutes. Valid arguments are: prompt, model",
            );
          }
          await ctx.writeResource("runResult", "run-1", {
            output: '{"transcription":"Fallback ok"}',
            capacityStop: false,
          });
        },
      },
    },
  };
  const swamp = inMemory([claude, legacyRunner]);
  await swamp.run("@josh/genealogy/readers/claude", "r1", "read", {
    folder: "/tmp/scan-1",
    prompt: "Read this",
    schema: { type: "object" },
    model: "claude-sonnet-4",
    agentVersion: "2.1.0",
    minutes: 15,
  });
  assertEquals(seenTimeLimits, [15, undefined]);
  assertEquals(
    swamp.of("@josh/genealogy/readers/claude", "r1").get("reading")?.output,
    '{"transcription":"Fallback ok"}',
  );
});

Deno.test("readers/claude derives distinct <=64-char agent names even for long colliding prefixes", () => {
  const prefix = "a".repeat(58);
  const first = agentNameFor(`${prefix}-one`);
  const second = agentNameFor(`${prefix}-two`);
  assertEquals(first !== second, true);
  assertEquals(first.length <= 64, true);
  assertEquals(second.length <= 64, true);
});

Deno.test("readers/claude requires agentVersion when no defaultAgentVersion is configured", async () => {
  const swamp = inMemory([claude]);
  await assertRejects(
    () =>
      swamp.run("@josh/genealogy/readers/claude", "r1", "read", {
        folder: "/tmp/scan-1",
        prompt: "Read this",
        schema: { type: "object" },
        model: "claude-sonnet-4",
      }),
    Error,
    "agentVersion",
  );
});
