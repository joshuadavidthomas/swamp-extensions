import { z } from "npm:zod@4";
import {
  type Context,
  JsonObject,
  keepAttributes,
  now,
} from "../../../../_shared/runtime.ts";
import {
  ReaderResult,
  shortHash,
} from "../../../../_shared/reader_backends.ts";

const MAX_AGENT_NAME_LENGTH = 64;
const SUFFIX = "-agent";
const HASH_LENGTH = 6;
const MAX_PLAIN_NAME_LENGTH = MAX_AGENT_NAME_LENGTH - SUFFIX.length;
const MAX_HASHED_PREFIX_LENGTH = MAX_AGENT_NAME_LENGTH - SUFFIX.length -
  HASH_LENGTH - 1;

/** Derive a <= 64-char @swamp/agent-runner instance name without truncating away distinctiveness. */
export function agentNameFor(definitionName: string): string {
  if (definitionName.length <= MAX_PLAIN_NAME_LENGTH) {
    return `${definitionName}${SUFFIX}`;
  }
  return `${definitionName.slice(0, MAX_HASHED_PREFIX_LENGTH)}-${
    shortHash(definitionName)
  }${SUFFIX}`;
}

/** Tools that could show Claude more than the scan images, or act on anything. */
export const NOT_FOR_READERS = [
  "Agent",
  "Artifact",
  "ArtifactComments",
  "ArtifactData",
  "Bash",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterWorktree",
  "ExitWorktree",
  "Glob",
  "Grep",
  "ListAgents",
  "ListMcpResourcesTool",
  "NotebookEdit",
  "PushNotification",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "SavePlugin",
  "ScheduleWakeup",
  "SendMessage",
  "Skill",
  "TaskStop",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
  "mcp__*",
];

const GlobalArgs = z.object({
  defaultAgentVersion: z.string().optional().describe(
    "Default Claude Code version for @swamp/agent-runner when not passed per call",
  ),
  auth: z.enum(["cli", "apiKey"]).default("cli").describe(
    "Authentication mode passed to @swamp/agent-runner",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const ReadArgs = z.object({
  folder: z.string().min(1).describe(
    "Neutral temporary folder containing only the scan images",
  ),
  prompt: z.string().min(1).describe("Blind reading instructions"),
  schema: JsonObject.describe("JSON Schema the answer must satisfy"),
  model: z.string().min(1).describe("Claude model identifier"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high")
    .describe("Reasoning effort level"),
  agentVersion: z.string().optional().describe(
    "Claude Code version for @swamp/agent-runner",
  ),
  minutes: z.number().positive().default(20).describe(
    "Timeout in minutes for one scan part",
  ),
});

/** Behavior definition for sealed blind scan reading via Claude and @swamp/agent-runner. */
export const behavior = {
  type: "@josh/genealogy/readers/claude",
  version: "2026.12.27.1",
  description:
    "Sealed blind scan reader powered by Claude through @swamp/agent-runner. All tools except Read are disabled.",
  globalArguments: GlobalArgs,
  upgrades: [
    {
      toVersion: "2026.12.27.1",
      description: "Initial version",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    reading: {
      description: "Structured result of one blind scan reading",
      schema: ReaderResult,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    read: {
      kind: "update",
      description:
        "Read one neutral scan folder with Claude in a sealed Read-only session",
      arguments: ReadArgs,
      execute: async (
        args: z.infer<typeof ReadArgs>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs);
        const version = args.agentVersion ?? settings.defaultAgentVersion;
        if (!version) {
          throw new Error(
            "Set agentVersion on the reader or defaultAgentVersion on reader-claude.",
          );
        }
        const agent = agentNameFor(context.definition.name);
        const baseArgs = {
          version,
          auth: settings.auth,
          provider: "claude",
          model: args.model,
          effort: args.effort,
          workingDir: args.folder,
          persistSession: false,
          outputSchema: args.schema,
          prompt: args.prompt,
          providerConfig: {
            claude: {
              allowedTools: ["Read"],
              disallowedTools: NOT_FOR_READERS,
            },
          },
        };
        let result = await context.runModel({
          modelType: "@swamp/agent-runner",
          name: agent,
          method: "run",
          arguments: { ...baseArgs, timeLimitMinutes: args.minutes },
        });
        // Older @swamp/agent-runner releases (< 2026.12.27.1) did not declare
        // timeLimitMinutes on run; fall back cleanly when rejected as unknown.
        if (
          !result.ok &&
          /unknown argument.*timeLimitMinutes/i.test(result.error.message)
        ) {
          result = await context.runModel({
            modelType: "@swamp/agent-runner",
            name: agent,
            method: "run",
            arguments: baseArgs,
          });
        }
        if (!result.ok) throw new Error(result.error.message);
        const names = new Set(result.resources.map((r) => r.name));
        const saved = (await context.readModelData(agent))
          .find((d) => names.has(d.name))?.attributes;
        return {
          dataHandles: [
            await context.writeResource("reading", "reading", {
              output: String(saved?.output ?? ""),
              outOfUsage: Boolean(saved?.capacityStop),
              sealed: true,
              at: now(),
            }),
          ],
        };
      },
    },
  },
};
