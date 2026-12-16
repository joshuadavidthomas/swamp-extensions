// SPDX-License-Identifier: MIT
/**
 * Summarizes what one runner, thread, workflow, or ops method did: the threads
 * it touched, questions waiting for a person, review findings, workflow runs,
 * and server usage. Only named fields are copied, so secrets in stored records
 * stay there.
 *
 * @module
 */
import { summarize } from "../behaviors/_lib/redact.ts";

type Json = Record<string, unknown>;

interface DataHandle {
  name: string;
  version: number;
  kind?: string;
  specName?: string;
  metadata?: { contentType?: string };
}

/** The parts of Swamp's method report context this report uses. */
export interface MethodReportContext {
  /** Swamp passes an object that prints as the type's name. */
  modelType: string | { toString(): string };
  modelId: string;
  definition: { name: string };
  methodName: string;
  executionStatus: "succeeded" | "failed";
  errorMessage?: string;
  dataHandles?: DataHandle[];
  dataRepository: {
    getContent(
      type: MethodReportContext["modelType"],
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
  data: Json | null;
}

/** One section: its Markdown lines, and its entry in the JSON result. */
interface Section {
  lines: string[];
  json: Json;
}

const CELL_LENGTH = 500;
const ERROR_LENGTH = 2_000;
const TOP_MODELS = 5;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const objects = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isObject) : [];

const safeText = (value: unknown, limit = CELL_LENGTH): string | null =>
  typeof value === "string" && value.trim() ? summarize(value, limit) : null;

const number = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const sum = (values: unknown[]): number =>
  values.reduce<number>((total, value) => total + number(value), 0);

/** Make text safe inside a Markdown table cell or list item. */
const inline = (value: unknown): string =>
  String(value ?? "—").replace(/\s+/g, " ")
    .replace(/[\\|<*`[\]]/g, (char) => char === "<" ? "&lt;" : `\\${char}`);

const row = (cells: unknown[]): string =>
  `| ${cells.map(inline).join(" | ")} |`;

function table(headings: string[], rows: unknown[][]): string[] {
  return [row(headings), row(headings.map(() => "---")), ...rows.map(row)];
}

function countBy(values: unknown[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    const key = safeText(value) ?? "unknown";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

const listCounts = (counts: Record<string, number>): string =>
  Object.entries(counts).map(([name, count]) => `${count} ${name}`).join(", ");

async function readJson(
  context: MethodReportContext,
  { name, version }: DataHandle,
): Promise<Json | null> {
  try {
    const bytes = await context.dataRepository.getContent(
      context.modelType,
      context.modelId,
      name,
      version,
    );
    const value = bytes && JSON.parse(new TextDecoder().decode(bytes));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function fileTypeOf({ kind, metadata }: DataHandle): string | null {
  const contentType = metadata?.contentType;
  if (kind === "file") return contentType ?? "application/octet-stream";
  return contentType && !contentType.includes("json") ? contentType : null;
}

const readArtifacts = (context: MethodReportContext): Promise<Artifact[]> =>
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
function linkTarget(link: unknown): string | null {
  if (typeof link !== "string") return null;
  const target = link.match(/(?:https?|t3-thread):\/\/[^\s<>()"'\\]+/)?.[0];
  return target ? summarize(target, ERROR_LENGTH) : null;
}

function threadEntry(data: Json) {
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

const isThread = (data: Json): boolean =>
  typeof data.threadId === "string" &&
  typeof data.waitingForAnswer === "boolean";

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

function threadSection(records: Json[]): Section | null {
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

function reviewEntry(data: Json) {
  return {
    name: safeText(data.name),
    threadId: safeText(data.threadId),
    verdict: data.verdict === "pass" || data.verdict === "fail"
      ? data.verdict
      : null,
    summary: safeText(data.summary, ERROR_LENGTH),
    findings: objects(data.findings).map((finding) => ({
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

function reviewSection(records: Json[]): Section | null {
  const reviews = records
    .filter((data) => "verdict" in data && Array.isArray(data.findings))
    .map(reviewEntry);
  if (!reviews.length) return null;
  return { lines: reviews.flatMap(reviewLines), json: { reviews } };
}

const isOpenQuestion = ({ kind, status }: Json): boolean =>
  kind === "ask" && status === "running";

function workflowEntry(data: Json) {
  const steps = objects(data.steps);
  return {
    workflow: safeText(data.workflow),
    runId: safeText(data.runId),
    status: safeText(data.status),
    detail: safeText(data.detail),
    // Listings leave out steps, so they say nothing about questions.
    steps: Array.isArray(data.steps)
      ? countBy(steps.map((step) => step.status))
      : null,
    pendingQuestions: Array.isArray(data.steps)
      ? steps.filter(isOpenQuestion).length
      : null,
  };
}

const isWorkflowRun = (data: Json): boolean =>
  typeof data.workflow === "string" && typeof data.status === "string";

function workflowSection(records: Json[]): Section | null {
  const runs = records.flatMap((data) => [data, ...objects(data.runs)])
    .filter(isWorkflowRun).map(workflowEntry);
  const listed = records.filter((data) => Array.isArray(data.questions));
  if (!runs.length && !listed.length) return null;
  const pending = listed.length
    ? listed.flatMap((data) => objects(data.questions)).length
    : sum(runs.map((run) => run.pendingQuestions));
  const known = listed.length > 0 ||
    runs.some((run) => run.pendingQuestions !== null);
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
      ...(known ? [`Pending questions: ${pending}`] : []),
    ],
    json: { workflows: { runs, pendingQuestions: known ? pending : null } },
  };
}

const bucketTokens = ({ totals }: Json): number =>
  // Reasoning tokens are already part of the output count.
  isObject(totals)
    ? sum([
      totals.uncachedInputTokens,
      totals.cachedInputTokens,
      totals.cacheCreationTokens,
      totals.outputTokens,
    ])
    : 0;

function costByModel(buckets: Json[]): { model: string; costUsd: number }[] {
  const costs = new Map<string, number>();
  for (const { model, costUsd } of buckets) {
    const name = safeText(model) ?? "unknown";
    costs.set(name, (costs.get(name) ?? 0) + number(costUsd));
  }
  return [...costs].map(([model, costUsd]) => ({ model, costUsd }))
    .sort((a, b) => b.costUsd - a.costUsd).slice(0, TOP_MODELS);
}

function usageEntry(data: Json) {
  const buckets = objects(data.buckets);
  return {
    sinceDay: safeText(data.sinceDay),
    untilDay: safeText(data.untilDay),
    costUsd: sum(buckets.map((bucket) => bucket.costUsd)),
    tokens: sum(buckets.map(bucketTokens)),
    unpricedRecords: sum(buckets.map((bucket) => bucket.unpricedRecords)),
    refreshing: objects(data.sources).some((source) =>
      source.refreshing === true
    ),
    topModels: costByModel(buckets),
  };
}

const dollars = (value: number): string => `$${value.toFixed(2)}`;

function usageSection(records: Json[]): Section | null {
  const data = records.find((item) => Array.isArray(item.buckets));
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

const gibibytes = (bytes: unknown): string =>
  `${(number(bytes) / 2 ** 30).toFixed(1)} GiB`;

function hostSection(records: Json[]): Section | null {
  const data = records.find((item) =>
    typeof item.totalMemoryBytes === "number"
  );
  if (!data) return null;
  const host = {
    cpuUtilization: typeof data.cpuUtilization === "number"
      ? data.cpuUtilization
      : null,
    cpuCount: number(data.cpuCount),
    availableMemoryBytes: number(data.availableMemoryBytes),
    totalMemoryBytes: number(data.totalMemoryBytes),
    diskFreeBytes: typeof data.diskFreeBytes === "number"
      ? data.diskFreeBytes
      : null,
    diskTotalBytes: typeof data.diskTotalBytes === "number"
      ? data.diskTotalBytes
      : null,
  };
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

function overview(context: MethodReportContext): Section {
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
  execute: async (
    context: MethodReportContext,
  ): Promise<{ markdown: string; json: Json }> => {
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
