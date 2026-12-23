import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  now,
  one,
  type StoredRecord,
} from "./_lib/runtime.ts";
import { backoffMinutes, type Job } from "./_lib/jobs.ts";
import {
  allPagesIn,
  loadFilings,
  loadJobs,
  loadStates,
} from "./_lib/queue_data.ts";
import {
  currentReadings,
  readersNeeded,
  readingsLeft,
} from "./_lib/record_rules.ts";
import { askCodex } from "./_lib/codex.ts";

const GlobalArgs = z.object({
  pass: z.union([z.literal(1), z.literal(2)]).describe(
    "1 reads everything. 2 reads only what needs a second reader",
  ),
  provider: z.enum(["claude", "codex"]).default("claude"),
  model: z.string().describe("Give each pass a different model if you can"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  agentVersion: z.string().optional().describe(
    "Claude Code version to run. Codex runs as installed",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const Work = z.object({
  most: z.number().int().min(1).max(20).default(2),
  records: z.array(z.string()).optional().describe(
    "Read these. Otherwise, whatever is waiting to be read",
  ),
});

export const Attempt = z.object({
  record: z.string(),
  tries: z.number(),
  notBefore: z.string().nullable(),
  gaveUp: z.boolean(),
  error: z.string(),
  at: z.string(),
});
export type Attempt = z.infer<typeof Attempt>;
const MAX_TRIES = 3;
const MOST_PAGES = 72;
/** A long file is read a part at a time, so no agent has to hold it all. */
const PAGES_AT_ONCE = 12;

const Seen = z.object({
  transcription: z.string().min(1),
  unclear: z.array(z.object({
    reading: z.string(),
    other_possibilities: z.array(z.string()),
    where: z.string(),
  })),
  needs_second_reader: z.boolean(),
});

const PROMPT =
  `You are reading a scan of one historical record. The images are in this folder: a whole-page view of each page, and overlapping close-ups named by row and column. Open the whole page first, then every close-up of the part you are reading. Use only these images.

Write down what is on the page, not what it probably meant.
- Keep the original spelling, even when the same name is spelled differently in two places.
- Put [?] after a doubtful word and [illegible] where you can't read it. Never fill a gap with a guess.
- Mark crossed-out words, blank fields and changes of page.
- Include witnesses, neighbors, clerks and enslaved people. Don't infer relationships.
- List every doubtful name, number or date under "unclear", with the other readings the ink allows.
- Ask for a second reader if anything is handwritten, faded or damaged.`;

/** Whether this reader should read the record now. */
export function shouldRead(
  data: StoredRecord[],
  reader: string,
  pass: 1 | 2,
  attempt: Attempt | null,
  at: string,
): boolean {
  if (one(data, "citation")?.form !== "image") return false;
  if (all(data, "scanInfo").length === 0) return false;
  const disputedAt = String(one(data, "dispute")?.at ?? "");
  // A dispute asks for fresh readings, so old failures are forgotten too.
  if (attempt && attempt.at > disputedAt) {
    if (attempt.gaveUp || (attempt.notBefore ?? "") > at) return false;
  }
  return readersNeeded(data) >= pass && readingsLeft(data) > 0 &&
    !currentReadings(data).some((r) => r.blind && r.reader === reader);
}

/**
 * Records to look at, most wanted first: ones the queue filed, ones a claim
 * leans on, then ones attached by hand. A bulk import is left until a claim
 * cites it.
 */
export function worthReading(
  jobs: Job[],
  cited: string[],
  records: Map<string, StoredRecord[]>,
): string[] {
  const attached = [...records].filter(([, data]) =>
    all(data, "scanInfo").some((s) => s.read !== false)
  ).map(([name]) => name);
  const filed = jobs.flatMap((j) => j.fileAs?.record ?? []);
  return [...new Set([...filed, ...cited, ...attached])]
    .filter((name) => records.has(name));
}

async function closeUps(folder: string, scans: Uint8Array[], context: {
  extensionFile: (path: string) => string;
  signal: AbortSignal;
}): Promise<string[][]> {
  const source = await Deno.makeTempDir();
  try {
    for (const [i, bytes] of scans.entries()) {
      await Deno.writeFile(
        join(source, String(i + 1).padStart(3, "0")),
        bytes,
      );
    }
    const { success, stdout, stderr } = await new Deno.Command("uv", {
      args: [
        "run",
        "--quiet",
        "--script",
        context.extensionFile("files/closeups.py"),
        source,
        folder,
        String(MOST_PAGES),
        String(PAGES_AT_ONCE),
      ],
      signal: context.signal,
    }).output();
    if (!success) throw new Error(new TextDecoder().decode(stderr).trim());
    return z.array(z.array(z.string())).parse(
      JSON.parse(new TextDecoder().decode(stdout)),
    );
  } finally {
    await Deno.remove(source, { recursive: true });
  }
}

/** The account's usage ran out. Nothing is wrong with the scan. */
class OutOfUsage extends Error {}

async function readScan(
  context: Context<GlobalArgs>,
  args: GlobalArgs,
  record: string,
  data: StoredRecord[],
) {
  const scans = await Promise.all(
    all(data, "scanInfo").map((s) => String(s.file)).sort().map(
      async (file) => {
        const bytes = await context.dataRepository.getContent(
          "@josh/genealogy/record",
          record,
          `scan-${file}`,
        );
        if (!bytes) throw new Error(`The stored scan ${file} is missing.`);
        return bytes;
      },
    ),
  );
  // Our names for files and folders give the answer away, so use neutral ones.
  const folder = await Deno.makeTempDir({ prefix: "scan-" });
  try {
    const parts = await closeUps(folder, scans, context);
    const only = one(data, "citation")?.part;
    const seen = [];
    for (const [i, images] of parts.entries()) {
      const prompt = [
        PROMPT,
        ...(only ? [`Transcribe only this part: ${only}`] : []),
        ...(parts.length > 1
          ? [
            `This is part ${
              i + 1
            } of ${parts.length} of a long file. Other agents read the rest.`,
          ]
          : []),
        `The images, all of them:\n${images.join("\n")}`,
      ].join("\n\n");
      seen.push(await ask(context, args, join(folder, `${i + 1}`), prompt));
    }
    return {
      transcription: seen.map((s) => s.transcription).join("\n\n"),
      unclear: seen.flatMap((s) => s.unclear),
      needs_second_reader: seen.some((s) => s.needs_second_reader),
    };
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

/** Tools that could show Claude more than the pictures, or act on anything. */
const NOT_FOR_READERS = [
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

async function ask(
  context: Context<GlobalArgs>,
  { provider, model, effort, agentVersion }: GlobalArgs,
  folder: string,
  prompt: string,
) {
  const schema = strict(z.toJSONSchema(Seen));
  const answer = provider === "codex"
    ? await askCodex({
      folder,
      prompt,
      schema,
      model,
      effort,
      signal: context.signal,
    })
    : await askClaude();
  if (answer.outOfUsage) throw new OutOfUsage(answer.output);
  try {
    return Seen.parse(JSON.parse(answer.output));
  } catch {
    throw new Error(
      `The agent gave no usable answer: ${answer.output.slice(0, 300)}`,
    );
  }

  async function askClaude() {
    if (!agentVersion) throw new Error("Set agentVersion for this reader.");
    const agent = `${context.definition.name}-agent`;
    const result = await context.runModel({
      modelType: "@swamp/agent-runner",
      name: agent,
      method: "run",
      arguments: {
        version: agentVersion,
        auth: "cli",
        provider,
        model,
        effort,
        workingDir: folder,
        persistSession: false,
        outputSchema: schema,
        prompt,
        providerConfig: {
          claude: { allowedTools: ["Read"], disallowedTools: NOT_FOR_READERS },
        },
      },
    });
    if (!result.ok) throw new Error(result.error.message);
    const names = new Set(result.resources.map((r) => r.name));
    const saved = (await context.readModelData(agent))
      .find((d) => names.has(d.name))?.attributes;
    return {
      output: String(saved?.output),
      outOfUsage: !!saved?.capacityStop,
    };
  }
}

/** Codex refuses a schema with extra keys such as $schema. */
function strict({ $schema: _, ...schema }: Record<string, unknown>) {
  return schema;
}

export const behavior = {
  type: "@josh/genealogy/reader",
  version: "2026.12.23.3",
  description:
    "Reads scans with an agent that sees only the scan. Run two, so hard records get two separate readings.",
  globalArguments: GlobalArgs,
  resources: {
    attempt: {
      description: "A reading that failed, and when to try again",
      schema: Attempt,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    work: {
      kind: "update",
      description: "Read what is waiting, one record at a time",
      arguments: Work,
      execute: async (
        args: z.infer<typeof Work>,
        context: Context<GlobalArgs>,
      ) => {
        const settings = GlobalArgs.parse(context.globalArgs);
        const reader = `${context.definition.name} (${settings.model})`;
        const stored = (type: string) =>
          context.queryData(
            `modelType == "@josh/genealogy/${type}" && dataType == "resource"`,
          );
        const [jobs, states, filings, onFile, claims] = await Promise.all([
          loadJobs(context),
          loadStates(context),
          loadFilings(context),
          stored("record"),
          stored("claim"),
        ]);
        const records = new Map<string, StoredRecord[]>();
        for (const item of onFile) {
          const data = records.get(item.modelName);
          if (data) data.push(item);
          else records.set(item.modelName, [item]);
        }
        const cited = all(claims, "evidence").map((e) => String(e.record));
        const handles = [];
        let read = 0;
        for (
          const record of new Set(
            args.records ?? worthReading(jobs, cited, records),
          )
        ) {
          if (read >= args.most) break;
          const data = records.get(record) ?? [];
          if (!allPagesIn(record, jobs, states, filings, data)) continue;
          const failed = await context.readResource(`attempt-${record}`);
          const last = failed ? Attempt.parse(failed) : null;
          if (!shouldRead(data, reader, settings.pass, last, now())) continue;
          read++;
          try {
            const seen = await readScan(context, settings, record, data);
            const saved = await context.runModel({
              modelType: "@josh/genealogy/record",
              name: record,
              method: "read",
              arguments: {
                reader,
                text: seen.transcription,
                blind: true,
                hard: seen.needs_second_reader,
                unclear: seen.unclear.map((u) =>
                  `${u.reading} (${u.where}). Could be: ${
                    u.other_possibilities.join("; ") || "not known"
                  }`
                ),
              },
            });
            if (!saved.ok) throw new Error(saved.error.message);
          } catch (error) {
            context.signal.throwIfAborted();
            const full = error instanceof OutOfUsage;
            const tries = (last?.tries ?? 0) + (full ? 0 : 1);
            const wait = full ? 30 : backoffMinutes(tries);
            handles.push(
              await context.writeResource("attempt", `attempt-${record}`, {
                record,
                tries,
                notBefore: new Date(Date.now() + wait * 60_000).toISOString(),
                gaveUp: tries >= MAX_TRIES,
                error: error instanceof Error ? error.message : String(error),
                at: now(),
              }),
            );
            if (full) break;
          }
        }
        return { dataHandles: handles };
      },
    },
  },
};
