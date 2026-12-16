// SPDX-License-Identifier: MIT
/**
 * Summarizes what one runner, thread, workflow, or ops method did: the threads
 * it touched, questions waiting for a person, review findings, workflow runs,
 * and server usage. Only named fields are copied, so secrets in stored records
 * stay there.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { summarize } from "../behaviors/_lib/redact.ts";

// Every behavior stores its own kind of record, and older ones stay readable,
// so a field of the wrong type is read as absent instead of hiding the record.
const Text = z.string().optional().catch(undefined);
const Amount = z.number().optional().catch(undefined);
const Flag = z.boolean().optional().catch(undefined);

/** A list without the items that are not objects. */
const listOf = <S extends z.ZodObject>(item: S) =>
  z.array(z.unknown()).transform((items) =>
    items.flatMap((each) => {
      const parsed = item.safeParse(each);
      return parsed.success ? [parsed.data] : [];
    })
  ).optional().catch(undefined);

const WorkflowRun = z.object({
  workflow: Text,
  runId: Text,
  status: Text,
  detail: Text,
  steps: listOf(z.object({ kind: Text, status: Text })),
});
type WorkflowRun = z.output<typeof WorkflowRun>;

const Bucket = z.object({
  model: Text,
  costUsd: Amount,
  unpricedRecords: Amount,
  totals: z.object({
    uncachedInputTokens: Amount,
    cachedInputTokens: Amount,
    cacheCreationTokens: Amount,
    outputTokens: Amount,
  }).optional().catch(undefined),
});
type Bucket = z.output<typeof Bucket>;

/** The fields this report reads, from every kind of record it summarizes. */
const StoredRecord = WorkflowRun.extend({
  name: Text,
  // A run, or the review built on one.
  threadId: Text,
  link: Text,
  waitingForAnswer: Flag,
  timedOut: Flag,
  error: Text,
  // Null when a custom review schema leaves the verdict out.
  verdict: z.enum(["pass", "fail"]).nullish().catch(null),
  summary: Text,
  findings: listOf(z.object({
    severity: Text,
    area: Text,
    issue: Text,
    suggestion: Text,
  })),
  // Workflow listings.
  runs: listOf(WorkflowRun),
  questions: listOf(z.object({})),
  // Usage.
  sinceDay: Text,
  untilDay: Text,
  buckets: listOf(Bucket),
  sources: listOf(z.object({ refreshing: Flag })),
  // Host resources.
  cpuUtilization: Amount,
  cpuCount: Amount,
  availableMemoryBytes: Amount,
  totalMemoryBytes: Amount,
  diskFreeBytes: Amount,
  diskTotalBytes: Amount,
});
type StoredRecord = z.output<typeof StoredRecord>;

interface DataHandle {
  name: string;
  version: number;
  kind?: string;
  specName?: string;
  metadata?: { contentType?: string };
}

/** The parts of Swamp's method report context this report uses. */
export interface MethodReportContext<
  TModelType extends string | { toString(): string } =
    | string
    | { toString(): string },
> {
  /** Swamp passes an object that prints as the type's name. */
  modelType: TModelType;
  modelId: string;
  definition: { name: string };
  methodName: string;
  executionStatus: "succeeded" | "failed";
  errorMessage?: string;
  dataHandles?: DataHandle[];
  dataRepository: {
    getContent(
      type: TModelType,
      modelId: string,
      dataName: string,
      version?: number,
    ): Promise<Uint8Array | null>;
  };
}

interface Artifact {
  name: string;
  version: number;
  /** The type of a stored file, such as a diff; null for a JSON record. */
  fileType: string | null;
  /** Null for a file, and for a record that is not a readable JSON object. */
  data: StoredRecord | null;
}

/** The JSON result. A section without records to describe adds nothing. */
export interface Summary {
  behavior: string;
  behaviorType: string;
  method: string;
  executionStatus: MethodReportContext["executionStatus"];
  error: string | null;
  waitingForAnswer?: boolean;
  threads?: ThreadEntry[];
  reviews?: ReturnType<typeof reviewEntry>[];
  workflows?: {
    runs: ReturnType<typeof workflowEntry>[];
    pendingQuestions: number | null;
  };
  usage?: ReturnType<typeof usageEntry>;
  host?: ReturnType<typeof hostEntry>;
  records: (Omit<Artifact, "data"> & { readable: boolean })[];
}

/** One section: its Markdown lines, and its entry in the JSON result. */
interface Section {
  lines: string[];
  json: Partial<Summary>;
}

const CELL_LENGTH = 500;
const ERROR_LENGTH = 2_000;
const TOP_MODELS = 5;

const safeText = (value?: string, limit = CELL_LENGTH): string | null =>
  value?.trim() ? summarize(value, limit) : null;

const sum = (values: (number | undefined)[]): number =>
  values.reduce<number>((total, value) => total + (value ?? 0), 0);

type Cell = string | number | null | undefined;

/** Make text safe inside a Markdown table cell or list item. */
const inline = (value: Cell): string =>
  String(value ?? "—").replace(/\s+/g, " ")
    .replace(/[\\|<*`[\]]/g, (char) => char === "<" ? "&lt;" : `\\${char}`);

const row = (cells: Cell[]): string => `| ${cells.map(inline).join(" | ")} |`;

function table(headings: string[], rows: Cell[][]): string[] {
  return [row(headings), row(headings.map(() => "---")), ...rows.map(row)];
}

function countBy(values: (string | undefined)[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    const key = safeText(value) ?? "unknown";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

const listCounts = (counts: Record<string, number>): string =>
  Object.entries(counts).map(([name, count]) => `${count} ${name}`).join(", ");

async function readJson<TModelType extends string | { toString(): string }>(
  context: MethodReportContext<TModelType>,
  { name, version }: DataHandle,
): Promise<StoredRecord | null> {
  try {
    const bytes = await context.dataRepository.getContent(
      context.modelType,
      context.modelId,
      name,
      version,
    );
    const value = bytes && JSON.parse(new TextDecoder().decode(bytes));
    return StoredRecord.safeParse(value).data ?? null;
  } catch {
    return null;
  }
}

function fileTypeOf({ kind, metadata }: DataHandle): string | null {
  const contentType = metadata?.contentType;
  if (kind === "file") return contentType ?? "application/octet-stream";
  return contentType && !contentType.includes("json") ? contentType : null;
}

const readArtifacts = <TModelType extends string | { toString(): string }>(
  context: MethodReportContext<TModelType>,
): Promise<Artifact[]> =>
  Promise.all(
    (context.dataHandles ?? []).map(async (handle) => {
      const fileType = fileTypeOf(handle);
      return {
        name: handle.name,
        version: handle.version,
        fileType,
        data: fileType ? null : await readJson(context, handle),
      };
    }),
  );

/**
 * Find the address in a link. T3 Code sends a web address to outside clients,
 * and a Markdown link with its own scheme to clients inside a thread.
 */
function linkTarget(link?: string): string | null {
  const target = link?.match(/(?:https?|t3-thread):\/\/[^\s<>()"'\\]+/)?.[0];
  return target ? summarize(target, ERROR_LENGTH) : null;
}

function threadEntry(data: StoredRecord) {
  return {
    name: safeText(data.name),
    threadId: String(data.threadId),
    runId: safeText(data.runId),
    link: linkTarget(data.link),
    status: safeText(data.status),
    waitingForAnswer: data.waitingForAnswer === true,
    timedOut: data.timedOut === true,
    error: safeText(data.error, ERROR_LENGTH),
  };
}
type ThreadEntry = ReturnType<typeof threadEntry>;

const isThread = (data: StoredRecord): boolean =>
  data.threadId !== undefined && data.waitingForAnswer !== undefined;

const threadLink = ({ threadId, link }: ThreadEntry): string =>
  link ? `[${inline(threadId)}](<${link}>)` : inline(threadId);

function threadLines(thread: ThreadEntry): string[] {
  const notes = [
    thread.timedOut ? "the wait timed out" : null,
    thread.error ? `error: ${inline(thread.error)}` : null,
  ].filter(Boolean);
  const label = thread.name ? `${inline(thread.name)}: ` : "";
  const suffix = notes.length ? ` (${notes.join("; ")})` : "";
  return [
    `- ${label}${threadLink(thread)} — ${inline(thread.status)}${suffix}`,
  ];
}

function threadSection(records: StoredRecord[]): Section | null {
  // A review stores its run and its verdict, which describe one thread.
  const threads = [
    ...new Map(
      records.filter(isThread).map(threadEntry).map((item) => [
        item.threadId,
        item,
      ]),
    ).values(),
  ];
  if (!threads.length) return null;
  const waiting = threads.filter((thread) => thread.waitingForAnswer);
  const callouts = waiting.flatMap((thread) => [
    `> **WAITING FOR ANSWER**: ${
      threadLink(thread)
    } needs a reply from a person.`,
    "",
  ]);
  return {
    lines: [...callouts, "## Threads", "", ...threads.flatMap(threadLines)],
    json: { waitingForAnswer: waiting.length > 0, threads },
  };
}

function reviewEntry(data: StoredRecord) {
  return {
    name: safeText(data.name),
    threadId: safeText(data.threadId),
    verdict: data.verdict ?? null,
    summary: safeText(data.summary, ERROR_LENGTH),
    findings: (data.findings ?? []).map((finding) => ({
      severity: safeText(finding.severity),
      area: safeText(finding.area),
      issue: safeText(finding.issue),
      suggestion: safeText(finding.suggestion),
    })),
  };
}

function reviewLines(
  { name, verdict, summary, findings }: ReturnType<typeof reviewEntry>,
): string[] {
  const heading = `## Review: ${verdict?.toUpperCase() ?? "NO VERDICT"}`;
  return [
    name ? `${heading} — ${inline(name)}` : heading,
    "",
    ...(summary ? [inline(summary), ""] : []),
    ...(findings.length
      ? table(
        ["Severity", "Area", "Issue", "Suggestion"],
        findings.map((item) => [
          item.severity,
          item.area,
          item.issue,
          item.suggestion,
        ]),
      )
      : ["No findings."]),
    "",
  ];
}

function reviewSection(records: StoredRecord[]): Section | null {
  const reviews = records
    .filter((data) => data.verdict !== undefined && data.findings)
    .map(reviewEntry);
  if (!reviews.length) return null;
  return { lines: reviews.flatMap(reviewLines), json: { reviews } };
}

function workflowEntry(data: WorkflowRun) {
  const { steps } = data;
  return {
    workflow: safeText(data.workflow),
    runId: safeText(data.runId),
    status: safeText(data.status),
    detail: safeText(data.detail),
    // Listings leave out steps, so they say nothing about questions.
    steps: steps ? countBy(steps.map((step) => step.status)) : null,
    pendingQuestions: steps
      ? steps.filter(({ kind, status }) =>
        kind === "ask" && status === "running"
      ).length
      : null,
  };
}

const isWorkflowRun = (data: WorkflowRun): boolean =>
  data.workflow !== undefined && data.status !== undefined;

/** Count the questions open in runs, or null when none of them lists steps. */
function countPending(
  runs: ReturnType<typeof workflowEntry>[],
): number | null {
  const counts = runs.map((run) => run.pendingQuestions)
    .filter((count) => count !== null);
  return counts.length ? sum(counts) : null;
}

function workflowSection(records: StoredRecord[]): Section | null {
  const runs = records.flatMap((data) => [data, ...data.runs ?? []])
    .filter(isWorkflowRun).map(workflowEntry);
  const listed = records.flatMap((data) =>
    data.questions ? [data.questions] : []
  );
  if (!runs.length && !listed.length) return null;
  const pending = listed.length ? listed.flat().length : countPending(runs);
  const rows = runs.map((run) => [
    run.workflow,
    run.runId,
    run.status,
    run.steps && listCounts(run.steps),
    run.detail,
  ]);
  return {
    lines: [
      "## Workflows",
      "",
      ...(rows.length
        ? [...table(["Workflow", "Run", "Status", "Steps", "Detail"], rows), ""]
        : []),
      ...(pending === null ? [] : [`Pending questions: ${pending}`]),
    ],
    json: { workflows: { runs, pendingQuestions: pending } },
  };
}

const bucketTokens = ({ totals }: Bucket): number =>
  // Reasoning tokens are already part of the output count.
  totals
    ? sum([
      totals.uncachedInputTokens,
      totals.cachedInputTokens,
      totals.cacheCreationTokens,
      totals.outputTokens,
    ])
    : 0;

function costByModel(buckets: Bucket[]): { model: string; costUsd: number }[] {
  const costs = new Map<string, number>();
  for (const { model, costUsd } of buckets) {
    const name = safeText(model) ?? "unknown";
    costs.set(name, (costs.get(name) ?? 0) + (costUsd ?? 0));
  }
  return [...costs].map(([model, costUsd]) => ({ model, costUsd }))
    .sort((a, b) => b.costUsd - a.costUsd).slice(0, TOP_MODELS);
}

function usageEntry(data: StoredRecord) {
  const buckets = data.buckets ?? [];
  return {
    sinceDay: safeText(data.sinceDay),
    untilDay: safeText(data.untilDay),
    costUsd: sum(buckets.map((bucket) => bucket.costUsd)),
    tokens: sum(buckets.map(bucketTokens)),
    unpricedRecords: sum(buckets.map((bucket) => bucket.unpricedRecords)),
    refreshing: (data.sources ?? []).some((source) =>
      source.refreshing === true
    ),
    topModels: costByModel(buckets),
  };
}

const dollars = (value: number): string => `$${value.toFixed(2)}`;

function usageSection(records: StoredRecord[]): Section | null {
  const data = records.find((item) => item.buckets);
  if (!data) return null;
  const usage = usageEntry(data);
  const notes = [
    usage.unpricedRecords
      ? `${usage.unpricedRecords} records have no price, so the cost is incomplete.`
      : null,
    usage.refreshing ? "A newer scan was still running." : null,
  ].filter((note) => note !== null);
  return {
    lines: [
      "## Usage",
      "",
      `${inline(usage.sinceDay)} to ${inline(usage.untilDay)}: ${
        dollars(usage.costUsd)
      }, ${usage.tokens.toLocaleString("en-US")} tokens`,
      "",
      ...table(
        ["Model", "Cost"],
        usage.topModels.map((item) => [item.model, dollars(item.costUsd)]),
      ),
      ...notes.flatMap((note) => ["", note]),
    ],
    json: { usage },
  };
}

const gibibytes = (bytes: number | null): string =>
  `${((bytes ?? 0) / 2 ** 30).toFixed(1)} GiB`;

function hostEntry(data: StoredRecord) {
  return {
    cpuUtilization: data.cpuUtilization ?? null,
    cpuCount: data.cpuCount ?? 0,
    availableMemoryBytes: data.availableMemoryBytes ?? 0,
    totalMemoryBytes: data.totalMemoryBytes ?? 0,
    diskFreeBytes: data.diskFreeBytes ?? null,
    diskTotalBytes: data.diskTotalBytes ?? null,
  };
}

function hostSection(records: StoredRecord[]): Section | null {
  const data = records.find((item) => item.totalMemoryBytes !== undefined);
  if (!data) return null;
  const host = hostEntry(data);
  const cpu = host.cpuUtilization === null
    ? "unknown"
    : `${Math.round(host.cpuUtilization * 100)}%`;
  const disk = host.diskFreeBytes === null
    ? "unknown"
    : `${gibibytes(host.diskFreeBytes)} free of ${
      gibibytes(host.diskTotalBytes)
    }`;
  return {
    lines: [
      "## Host",
      "",
      `- CPU: ${cpu} of ${host.cpuCount} cores`,
      `- Memory: ${gibibytes(host.availableMemoryBytes)} free of ${
        gibibytes(host.totalMemoryBytes)
      }`,
      `- Disk: ${disk}`,
    ],
    json: { host },
  };
}

const SECTIONS = [
  threadSection,
  reviewSection,
  workflowSection,
  usageSection,
  hostSection,
];

function recordSection(artifacts: Artifact[]): Section {
  const records = artifacts.map(({ name, version, fileType, data }) => ({
    name,
    version,
    fileType,
    readable: data !== null,
  }));
  const lines = records.map(({ name, version, fileType, readable }) => {
    const unread = fileType ? "file" : "not readable as JSON";
    return `- ${inline(name)} v${version}${readable ? "" : ` (${unread})`}`;
  });
  return {
    lines: [
      "## Records",
      "",
      ...(lines.length ? lines : ["The method stored nothing."]),
    ],
    json: { records },
  };
}

function overview<TModelType extends string | { toString(): string }>(
  context: MethodReportContext<TModelType>,
): Section {
  const error = safeText(context.errorMessage, ERROR_LENGTH);
  const behavior = context.definition.name;
  const behaviorType = String(context.modelType);
  return {
    lines: [
      `# T3 Code: ${inline(behavior)} ${inline(context.methodName)}`,
      "",
      `**${context.executionStatus.toUpperCase()}** — ${inline(behaviorType)}`,
      ...(error ? ["", `Error: ${inline(error)}`] : []),
    ],
    json: {
      behavior,
      behaviorType,
      method: context.methodName,
      executionStatus: context.executionStatus,
      error,
    },
  };
}

/** Summarizes one T3 Code method run as Markdown and JSON. */
export const report = {
  name: "@josh/t3code-summary",
  description:
    "Threads, open questions, review findings, workflow runs, and usage from one T3 Code method run",
  scope: "method" as const,
  labels: ["t3code", "agents"],
  execute: async <TModelType extends string | { toString(): string }>(
    context: MethodReportContext<TModelType>,
  ): Promise<{ markdown: string; json: Summary }> => {
    const artifacts = await readArtifacts(context);
    const records = artifacts.flatMap(({ data }) => data ? [data] : []);
    const sections = [
      overview(context),
      ...SECTIONS.map((build) => build(records)).filter((item) =>
        item !== null
      ),
      recordSection(artifacts),
    ];
    return {
      markdown: sections.map(({ lines }) => lines.join("\n").trimEnd())
        .join("\n\n") + "\n",
      json: Object.assign({}, ...sections.map(({ json }) => json)),
    };
  },
};
