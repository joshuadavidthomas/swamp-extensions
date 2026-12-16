// SPDX-License-Identifier: MIT
/**
 * Receives T3 Code milestones from `swamp serve`. T3 Code delivers MCP events
 * (`io.modelcontextprotocol/events`) as signed Standard Webhooks: an HMAC-SHA256
 * over `<webhook-id>.<webhook-timestamp>.<body>`, keyed by the `whsec_` secret
 * the subscriber chose.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { summarize } from "../behaviors/_lib/redact.ts";
import type { JsonRecord, JsonValue } from "../behaviors/_lib/schemas.ts";

/** Any JSON payload received or normalized by the webhook handler. */
export type WebhookPayload = JsonRecord | JsonValue | undefined;

const SIGNATURE = "webhook-signature";
const ID = "webhook-id";
const TIMESTAMP = "webhook-timestamp";
const SUBSCRIPTION = "x-mcp-subscription-id";

const SECRET_PREFIX = "whsec_";
/** T3 Code signs every attempt afresh, so an old timestamp is a replay. */
const TOLERANCE_SECONDS = 300;
const SUMMARY_LENGTH = 2_000;

/** Milestones that describe a state rather than name an outcome. */
const IMPLIED_STATUS = new Map<string, string>([
  ["thread.needs_input", "waiting"],
  ["thread.guest_request", "waiting"],
  ["workflow.run_started", "running"],
  ["workflow.needs_input", "waiting"],
  ["workflow.run_paused", "paused"],
  ["workflow.run_resumed", "running"],
]);

interface Settings {
  eventTypes?: string[];
  environmentId?: string;
  appUrl?: string;
}

/** What a workflow receives as `webhook.body`. Absent facts are null. */
export interface T3CodeEvent {
  /** A milestone type, or `gap` or `terminated`. */
  event: string;
  /** The same on every retry of one delivery. */
  eventId: string | null;
  subscriptionId: string | null;
  timestamp: string | null;
  cursor: string | null;
  sequence: number | null;
  environmentId: string | null;
  projectId: string | null;
  threadId: string | null;
  parentThreadId: string | null;
  runId: string | null;
  workflowRunId: string | null;
  workflow: string | null;
  status: string | null;
  link: string | null;
  actor: string | null;
  isSubagentChild: boolean;
  /** `user_input` or `approval`, when an agent waits. */
  inputKind: string | null;
  requestId: string | null;
  guestMessageId: string | null;
  step: string | null;
  pullRequests: { host: string; repository: string; number: number }[];
  watchEnded: boolean;
  title: string | null;
  summary: string | null;
}

/** The handshake T3 Code performs before it accepts a subscription. */
interface Verification {
  event: "verification";
  challenge: string;
}

interface Reply {
  status: number;
  body: unknown;
  enqueue: boolean;
}

// A delivery is signed, so a field of the wrong type is read as absent rather
// than refused: T3 Code would retry a refused delivery without changing it.
const Text = z.string().min(1).nullable().catch(null);
const Prose = Text.transform((found) =>
  found && summarize(found, SUMMARY_LENGTH)
);
const Flag = z.boolean().catch(false);

/** What a milestone says happened. Each type sets only some of these. */
const Milestone = z.object({
  projectId: Text,
  threadId: Text,
  parentThreadId: Text,
  runId: Text,
  workflowRunId: Text,
  workflow: Text,
  outcome: Text,
  resolution: Text,
  actor: z.object({ type: Text }).catch({ type: null }),
  isSubagentChild: Flag,
  kind: Text,
  requestId: Text,
  guestMessageId: Text,
  step: Text,
  pullRequests: z.array(
    z.object({
      host: z.unknown().optional(),
      repository: z.unknown().optional(),
      number: z.unknown().optional(),
    }).catch({}),
  ).catch([]),
  watchEnded: Flag,
  runTitle: Prose,
  question: Prose,
  summary: Prose,
  reason: Prose,
  detail: Prose,
});
type Milestone = z.output<typeof Milestone>;

/** A delivery: a named milestone, or a control message with a type. */
const Envelope = z.object({
  type: Text,
  name: Text,
  eventId: Text,
  timestamp: Text,
  cursor: Text,
  challenge: z.unknown().optional(),
  error: z.object({ message: z.unknown().optional() }).catch({}),
  data: Milestone.optional().catch(undefined),
});
type Envelope = z.output<typeof Envelope>;

/** The fields of a normalized body that decide the reply. */
const Normalized = z.object({
  event: z.string().optional().catch(undefined),
  challenge: z.unknown().optional(),
}).catch({});

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function importSecret(secret: string): Promise<CryptoKey | null> {
  if (!secret.startsWith(SECRET_PREFIX)) return null;
  const bytes = decodeBase64(secret.slice(SECRET_PREFIX.length));
  if (!bytes || bytes.length < 24 || bytes.length > 64) return null;
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  return await crypto.subtle.importKey("raw", bytes, algorithm, false, [
    "verify",
  ]);
}

function isFresh(timestamp: string): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const age = Date.now() / 1000 - Number(timestamp);
  return Math.abs(age) <= TOLERANCE_SECONDS;
}

function signedContent(
  id: string,
  timestamp: string,
  body: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const content = new Uint8Array(prefix.length + body.length);
  content.set(prefix);
  content.set(body, prefix.length);
  return content;
}

const MAX_SIGNATURES = 8;
const SHA256_BYTES = 32;

/** Signatures in a header. T3 Code sends two while a secret is being rotated. */
const signatures = (header: string): Uint8Array<ArrayBuffer>[] =>
  header.split(" ")
    .filter((part) => part.startsWith("v1,"))
    .slice(0, MAX_SIGNATURES)
    .map((part) => decodeBase64(part.slice(3)))
    .filter((bytes): bytes is Uint8Array<ArrayBuffer> =>
      bytes !== null && bytes.length === SHA256_BYTES
    );

async function verify(
  body: Uint8Array,
  headers: Headers,
  secret: string,
): Promise<boolean> {
  const id = headers.get(ID);
  const timestamp = headers.get(TIMESTAMP);
  if (!id || !timestamp || !isFresh(timestamp)) return false;
  const key = await importSecret(secret);
  if (!key) return false;
  const content = signedContent(id, timestamp, body);
  // Web Crypto compares an HMAC in constant time.
  const results = await Promise.all(
    signatures(headers.get(SIGNATURE) ?? "").map((signature) =>
      crypto.subtle.verify("HMAC", key, signature, content)
    ),
  );
  return results.includes(true);
}

/** Read the position out of an `<epoch>.<sequence>` cursor. */
function sequenceOf(cursor: string | null): number | null {
  const match = cursor?.match(/\.(\d{1,15})$/);
  return match ? Number(match[1]) : null;
}

// T3 Code's hosted links also escape the punctuation encodeURIComponent keeps.
const linkSegment = (id: string): string =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Deliveries name no environment, so a link needs the configured one. */
function linkTo(
  threadId: string | null,
  { environmentId, appUrl = "https://app.t3.codes" }: Settings,
): string | null {
  if (!threadId || !environmentId) return null;
  const path = `/threads/${linkSegment(environmentId)}/${
    linkSegment(threadId)
  }`;
  return new URL(path, appUrl).href;
}

function pullRequestsOf(
  { pullRequests }: Milestone,
): T3CodeEvent["pullRequests"] {
  return pullRequests.map(({ host, repository, number }) => ({
    host: String(host),
    repository: String(repository),
    number: Number(number),
  }));
}

function statusOf(event: string, data: Milestone): string | null {
  return data.outcome ?? data.resolution ?? IMPLIED_STATUS.get(event) ?? null;
}

const summaryOf = (data: Milestone): string | null =>
  data.question ?? data.summary ?? data.reason ?? data.detail;

/** Fields every delivery has, whatever it reports. */
function describe(
  event: string,
  { eventId, timestamp, cursor }: Envelope,
  data: Milestone,
  headers: Record<string, string>,
  settings: Settings,
): T3CodeEvent {
  const { threadId } = data;
  return {
    event,
    eventId: headers[ID] || eventId,
    subscriptionId: headers[SUBSCRIPTION] || null,
    timestamp,
    cursor,
    sequence: sequenceOf(cursor),
    environmentId: settings.environmentId ?? null,
    projectId: data.projectId,
    threadId,
    parentThreadId: data.parentThreadId,
    runId: data.runId,
    workflowRunId: data.workflowRunId,
    workflow: data.workflow,
    status: statusOf(event, data),
    link: linkTo(threadId, settings),
    actor: data.actor.type,
    isSubagentChild: data.isSubagentChild,
    inputKind: data.kind,
    requestId: data.requestId,
    guestMessageId: data.guestMessageId,
    step: data.step,
    pullRequests: pullRequestsOf(data),
    watchEnded: data.watchEnded,
    title: data.runTitle,
    summary: summaryOf(data),
  };
}

/** Turn a delivery into the body workflows see, or null when it is neither. */
function normalize(
  body: WebhookPayload,
  headers: Record<string, string>,
  settings: Settings,
): T3CodeEvent | Verification | null {
  const envelope = Envelope.safeParse(body).data;
  if (!envelope) return null;
  const control = envelope.type;
  if (control === "verification") {
    return { event: control, challenge: String(envelope.challenge) };
  }
  if (control === "gap") {
    return describe(control, envelope, Milestone.parse({}), headers, settings);
  }
  if (control === "terminated") {
    const reason = envelope.error.message;
    const data = Milestone.parse({ outcome: control, reason });
    return describe(control, envelope, data, headers, settings);
  }
  const { name } = envelope;
  if (control || !name) return null;
  return describe(
    name,
    envelope,
    envelope.data ?? Milestone.parse({}),
    headers,
    settings,
  );
}

/**
 * Answer the handshake, and acknowledge unwanted deliveries so that T3 Code
 * does not retry them. Returning undefined starts the workflow.
 */
function respond(
  payload: { body: unknown },
  { eventTypes }: Settings,
): Reply | undefined {
  const { event, challenge } = Normalized.parse(payload.body);
  if (event === "verification") {
    return { status: 200, body: { challenge }, enqueue: false };
  }
  const wanted = event !== undefined &&
    (!eventTypes || eventTypes.includes(event));
  return wanted
    ? undefined
    : { status: 200, body: { status: "ignored" }, enqueue: false };
}

/** Verifies and normalizes T3 Code milestone deliveries. */
export const webhook = {
  type: "@josh/t3code-events",
  name: "T3 Code events",
  description:
    "Starts a workflow when a T3 Code turn ends, an agent or guest needs an answer, a watched pull request changes, or a workflow run changes state",
  configSchema: z.strictObject({
    eventTypes: z.array(z.enum([
      "thread.run_settled",
      "thread.needs_input",
      "thread.input_resolved",
      "thread.guest_request",
      "thread.guest_request_resolved",
      "pr.watch_wake",
      "workflow.run_started",
      "workflow.needs_input",
      "workflow.input_resolved",
      "workflow.run_paused",
      "workflow.run_resumed",
      "workflow.run_ended",
      "gap",
      "terminated",
    ])).min(1).optional().describe(
      "Events that start the workflow. Everything does when omitted.",
    ),
    environmentId: z.string().trim().min(1).optional().describe(
      "The sending server's environment id, which deliveries leave out. Needed for links.",
    ),
    appUrl: z.url({ protocol: /^https?$/ }).default("https://app.t3.codes")
      .describe("T3 Code web app that links open."),
  }),
  createHandler: (settings: Settings) => {
    return {
      signatureHeader: SIGNATURE,
      requiredHeaders: [SIGNATURE, ID, TIMESTAMP],
      verify,
      transform: (body: WebhookPayload, headers: Record<string, string>) =>
        normalize(body, headers, settings),
      respond: (payload: { body: unknown }) => respond(payload, settings),
    };
  },
};
