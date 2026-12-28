import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import { ReadingBasis } from "./record_rules.ts";
import type { JsonRecord, StoredRecord } from "./runtime.ts";

/**
 * A scan left ready for an agent someone else starts, such as a child of the
 * thread the owner is in. Swamp can't start one of those itself.
 */
export const Handout = z.object({
  record: z.string(),
  folder: z.string(),
  tasks: z.array(z.string()).describe("Task files. Each needs its own agent"),
  model: z.string(),
  basis: ReadingBasis.optional().describe(
    "Scan checksums, scope, and dispute revision captured when the handout was prepared",
  ),
  startWith: z.record(z.string(), z.unknown()).describe(
    "How to start the agent, as the reader's settings give it",
  ),
  told: z.string().nullable().describe("When the main thread was told"),
  toldTo: z.string().nullable().default(null).describe(
    "The thread that was told. A new main thread has to be told again",
  ),
  closed: z.string().nullable(),
  at: z.string(),
});
export type Handout = z.infer<typeof Handout>;

const ANSWER = "answer.json";
/** A reading takes minutes. After this, the agent has died or was never started. */
export const ANSWER_HOURS = 2;
/** An answer this new may still be being written. */
const SETTLING_MS = 20_000;

export const openHandouts = (data: StoredRecord[]) =>
  data.filter((d) => d.specName === "handout" && !d.attributes.closed)
    .map((d) => Handout.parse(d.attributes));

/** Told long ago, and still no answer. One nobody was told about can wait. */
export const isStale = ({ told }: Handout, at: Date) =>
  told !== null && +at - Date.parse(told) > ANSWER_HOURS * 3_600_000;

/** Save one task beside its pictures. Returns the file to give the agent. */
export async function writeTask(
  folder: string,
  prompt: string,
  schema: JsonRecord,
): Promise<string> {
  const file = join(folder, "task.md");
  await Deno.writeTextFile(
    file,
    `${prompt}

The images are in ${folder}

Write your answer to ${
      join(folder, ANSWER)
    }. That is the only file to write. It is JSON that fits this schema, and nothing else:

${JSON.stringify(schema, null, 2)}

Then say only that you are done. Don't repeat the transcription.
`,
  );
  return file;
}

async function statOrNull(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.stat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** "gone" when the computer cleared the folder away. Null while unfinished. */
export async function answersTo(
  { tasks }: Handout,
): Promise<string[] | "gone" | null> {
  const answers = [];
  for (const task of tasks) {
    if (!await statOrNull(task)) return "gone";
    const file = join(task, "..", ANSWER);
    const info = await statOrNull(file);
    if (!info) return null;
    const text = await Deno.readTextFile(file);
    const isNew = Date.now() - Number(info.mtime) < SETTLING_MS;
    if (isNew && !isJson(text)) return null;
    answers.push(text);
  }
  return answers;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** What the main thread is told, and what the desk lists. */
export const handoutMessage = (
  reader: string,
  handouts: Handout[],
  repository: string,
) =>
  `Scans are ready to be read. For each file below, start one separate agent under this thread, unless one is already on it. Its whole task is: "Read <file> and do what it says." Tell it nothing else, and don't read the scan or the answer yourself.

${handouts.flatMap((h) => h.tasks).map((task) => `- ${task}`).join("\n")}

Model: ${handouts[0].model}
Start it with: ${JSON.stringify(handouts[0].startWith)}

When they have finished, run this in ${repository}:
swamp behavior run @josh/genealogy/reader work ${reader} --json`;
