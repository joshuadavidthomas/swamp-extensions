// SPDX-License-Identifier: MIT
import { assertWebhookExportConformance } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { assertEquals } from "jsr:@std/assert@1.0.14";
import type { z } from "npm:zod@4";
import type { JsonRecord } from "../behaviors/_lib/schemas.ts";
import {
  type T3CodeEvent,
  webhook,
  type WebhookPayload,
} from "./t3code_events.ts";

const secretOf = (bytes: Uint8Array): string =>
  `whsec_${btoa(String.fromCharCode(...bytes))}`;
const SECRET = secretOf(new Uint8Array(32).fill(7));
const OTHER_SECRET = secretOf(new Uint8Array(32).fill(8));

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Sign as T3 Code does: each key signs `<id>.<timestamp>.<body>`. */
async function sign(
  content: string,
  secret: string,
): Promise<string> {
  const raw = Uint8Array.from(
    atob(secret.slice("whsec_".length)),
    (char) => char.charCodeAt(0),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tag = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(content),
  );
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(tag)))}`;
}

async function headersFor(
  body: string,
  { id = "evt_1", timestamp = String(nowSeconds()), secrets = [SECRET] } = {},
): Promise<Record<string, string>> {
  const tags = await Promise.all(
    secrets.map((secret) => sign(`${id}.${timestamp}.${body}`, secret)),
  );
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": tags.join(" "),
    "x-mcp-subscription-id": "sub_1",
  };
}

const verify = (
  body: string,
  headers: Record<string, string>,
  secret = SECRET,
) =>
  webhook.createHandler({}).verify(
    new TextEncoder().encode(body),
    new Headers(headers),
    secret,
  );

/** Deliver a body the way `swamp serve` does once its signature is verified. */
function deliver(
  body: WebhookPayload,
  config: z.input<typeof webhook.configSchema> = {},
) {
  const handler = webhook.createHandler(webhook.configSchema.parse(config));
  const transformed = handler.transform(body, {
    "webhook-id": "evt_header",
    "webhook-signature": "[REDACTED]",
    "x-mcp-subscription-id": "sub_1",
  });
  // Serve stores the body as JSON before it responds.
  const stored = JSON.parse(JSON.stringify(transformed));
  return {
    body: stored as T3CodeEvent,
    reply: handler.respond({ body: stored }),
  };
}

const milestone = (type: string, fields: JsonRecord = {}) => ({
  eventId: "evt_header",
  name: type,
  timestamp: "2026-12-15T10:00:00.000Z",
  cursor: "mj2k1x.42",
  data: {
    id: `${type}:1`,
    occurredAt: "2026-12-15T10:00:00.000Z",
    projectId: "project-1",
    threadId: "thread-1",
    parentThreadId: null,
    actor: { type: "agent", id: "claude" },
    isSubagentChild: false,
    type,
    ...fields,
  },
});

Deno.test("the export meets Swamp's webhook contract", async () => {
  const body = JSON.stringify(milestone("thread.run_settled"));
  const headers = await headersFor(body);
  const { "webhook-id": _id, ...unnamed } = headers;
  const valid = { body, headers, secret: SECRET };
  await assertWebhookExportConformance(webhook, {
    config: { eventTypes: ["thread.run_settled"], environmentId: "env-1" },
    invalidConfigs: [{ eventTypes: ["thread.unknown"] }, { eventType: [] }],
    validRequest: valid,
    invalidRequests: [
      { ...valid, body: `${body} ` },
      { ...valid, headers: unnamed },
      { ...valid, secret: OTHER_SECRET },
      { ...valid, secret: "not-a-whsec-secret" },
    ],
  });
  const { signatureHeader, requiredHeaders } = webhook.createHandler({});
  assertEquals(signatureHeader, "webhook-signature");
  assertEquals(requiredHeaders, [
    "webhook-signature",
    "webhook-id",
    "webhook-timestamp",
  ]);
});

Deno.test("only the exact body signed with the secret verifies", async () => {
  const body = JSON.stringify(milestone("thread.run_settled"));
  const headers = await headersFor(body);
  assertEquals(await verify(body, headers), true);
  assertEquals(await verify(`${body} `, headers), false);
  assertEquals(await verify(body, headers, OTHER_SECRET), false);
  for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    const { [name]: _removed, ...rest } = headers;
    assertEquals(await verify(body, rest), false, name);
  }
});

Deno.test("a signature matches the Standard Webhooks reference vector", async () => {
  const referenceSecret = ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join(
    "_",
  );
  const signature = await sign(
    'msg_p5jXN8AQM9LWM0D4loKWxJek.1614265330.{"test": 2432232314}',
    referenceSecret,
  );
  assertEquals(signature, "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
});

Deno.test("either signature is accepted while a secret is rotated", async () => {
  const headers = await headersFor("{}", { secrets: [OTHER_SECRET, SECRET] });
  assertEquals(await verify("{}", headers), true);
  assertEquals(await verify("{}", headers, OTHER_SECRET), true);
});

Deno.test("altered and malformed signatures are rejected", async () => {
  const good = await headersFor("{}");
  const tag = good["webhook-signature"];
  const flipped = (tag[3] === "A" ? "B" : "A") + tag.slice(4);
  for (
    const signature of [
      "",
      "v1,",
      "v1,not base64!",
      tag.slice(3),
      tag.replace("v1,", "v1a,"),
      `v1,${flipped}`,
      tag.slice(0, 20),
    ]
  ) {
    const headers = { ...good, "webhook-signature": signature };
    assertEquals(await verify("{}", headers), false, signature);
  }
});

Deno.test("the signed id and timestamp cannot be changed", async () => {
  const good = await headersFor("{}");
  for (
    const [name, value] of [
      ["webhook-id", "evt_2"],
      ["webhook-timestamp", String(nowSeconds() - 1)],
    ]
  ) {
    assertEquals(await verify("{}", { ...good, [name]: value }), false);
  }
});

Deno.test("stale, future, and malformed timestamps are rejected", async () => {
  const cases: [string, boolean][] = [
    [String(nowSeconds() - 290), true],
    [String(nowSeconds() - 310), false],
    [String(nowSeconds() + 310), false],
    ["soon", false],
    ["1e9", false],
  ];
  for (const [timestamp, expected] of cases) {
    const headers = await headersFor("{}", { timestamp });
    assertEquals(await verify("{}", headers), expected, timestamp);
  }
});

Deno.test("a secret T3 Code would refuse verifies nothing", async () => {
  const headers = await headersFor("{}");
  for (
    const secret of [
      "",
      SECRET.slice("whsec_".length),
      "whsec_",
      "whsec_***",
      secretOf(new Uint8Array(23)),
      secretOf(new Uint8Array(65)),
    ]
  ) {
    assertEquals(await verify("{}", headers, secret), false);
  }
});

Deno.test("the handshake echoes the challenge without starting a run", () => {
  const { reply } = deliver({ type: "verification", challenge: "abc-123" }, {
    eventTypes: ["thread.run_settled"],
  });
  assertEquals(reply, {
    status: 200,
    body: { challenge: "abc-123" },
    enqueue: false,
  });
});

Deno.test("a finished turn is normalized", () => {
  const { body, reply } = deliver(
    milestone("thread.run_settled", {
      runId: "run-1",
      outcome: "completed",
      workflowRunId: "wf-1",
    }),
    { environmentId: "env.1" },
  );
  assertEquals(reply, undefined);
  assertEquals(body, {
    event: "thread.run_settled",
    eventId: "evt_header",
    subscriptionId: "sub_1",
    timestamp: "2026-12-15T10:00:00.000Z",
    cursor: "mj2k1x.42",
    sequence: 42,
    environmentId: "env.1",
    projectId: "project-1",
    threadId: "thread-1",
    parentThreadId: null,
    runId: "run-1",
    workflowRunId: "wf-1",
    workflow: null,
    status: "completed",
    link: "https://app.t3.codes/threads/env%2E1/thread-1",
    actor: "agent",
    isSubagentChild: false,
    inputKind: null,
    requestId: null,
    guestMessageId: null,
    step: null,
    pullRequests: [],
    watchEnded: false,
    title: null,
    summary: null,
  });
});

Deno.test("each milestone type has a status", () => {
  const cases: [string, JsonRecord, string][] = [
    ["thread.needs_input", { kind: "approval", requestId: "r" }, "waiting"],
    ["thread.input_resolved", { resolution: "expired" }, "expired"],
    ["thread.guest_request", { guestMessageId: "g" }, "waiting"],
    ["thread.guest_request_resolved", { resolution: "sent" }, "sent"],
    ["pr.watch_wake", { outcome: "updated" }, "updated"],
    ["workflow.run_started", {}, "running"],
    ["workflow.needs_input", { question: "Ship it?" }, "waiting"],
    ["workflow.input_resolved", { resolution: "answered" }, "answered"],
    ["workflow.run_paused", { reason: "A step failed." }, "paused"],
    ["workflow.run_resumed", {}, "running"],
    ["workflow.run_ended", { outcome: "stopped", detail: null }, "stopped"],
  ];
  for (const [type, fields, status] of cases) {
    assertEquals(deliver(milestone(type, fields)).body.status, status, type);
  }
});

Deno.test("without an environment id there is no link", () => {
  const { body } = deliver(milestone("thread.run_settled"));
  assertEquals([body.environmentId, body.link], [null, null]);
});

Deno.test("pull requests and workflow questions keep their details", () => {
  const pullRequest = { host: "github.com", repository: "a/b", number: 4 };
  const wake = deliver(milestone("pr.watch_wake", {
    pullRequests: [{ ...pullRequest, extra: "dropped" }],
    summary: "Checks failed.",
    watchEnded: true,
  })).body;
  assertEquals(wake.pullRequests, [pullRequest]);
  assertEquals([wake.summary, wake.watchEnded], ["Checks failed.", true]);

  const asked = deliver(
    milestone("workflow.needs_input", {
      projectId: null,
      threadId: null,
      workflowRunId: "wf-1",
      workflow: "triage",
      runTitle: "Issue 42",
      step: "approve",
      question: "Ship it?",
    }),
    { environmentId: "env" },
  ).body;
  assertEquals(
    [asked.workflow, asked.title, asked.step, asked.summary, asked.link],
    ["triage", "Issue 42", "approve", "Ship it?", null],
  );
});

Deno.test("credentials and guest details are left out", () => {
  const { body } = deliver(milestone("workflow.run_paused", {
    actor: { type: "guest", id: "share-1", label: "Robin" },
    shareId: "share-1",
    reason:
      "GET https://u:pw@example.com/a?key=hunter2 failed: Bearer abcdefghijklmnop1234",
    runTitle: "api_key=supersecretvalue",
  }));
  assertEquals(
    body.summary,
    "GET https://example.com/a failed: Bearer [redacted]",
  );
  assertEquals(body.title, "api_key=[redacted]");
  const stored = JSON.stringify(body);
  for (const hidden of ["share-1", "Robin", "hunter2", "supersecret"]) {
    assertEquals(stored.includes(hidden), false, hidden);
  }
});

Deno.test("a gap and an ended subscription start the workflow", () => {
  const gap = deliver({ type: "gap", cursor: "mj2k1x.90" });
  assertEquals(gap.reply, undefined);
  assertEquals([gap.body.event, gap.body.sequence], ["gap", 90]);
  assertEquals(gap.body.eventId, "evt_header");

  const ended = deliver({
    type: "terminated",
    error: { code: -32003, message: "Access revoked" },
  });
  assertEquals(ended.reply, undefined);
  assertEquals(
    [ended.body.event, ended.body.status, ended.body.summary],
    ["terminated", "terminated", "Access revoked"],
  );
});

Deno.test("unwanted and unrecognized deliveries are acknowledged only", () => {
  const ignored = { status: 200, body: { status: "ignored" }, enqueue: false };
  const config: z.input<typeof webhook.configSchema> = {
    eventTypes: ["thread.run_settled"],
  };
  assertEquals(deliver(milestone("pr.watch_wake"), config).reply, ignored);
  assertEquals(deliver({ type: "gap", cursor: "a.1" }, config).reply, ignored);
  assertEquals(
    deliver(milestone("thread.run_settled"), config).reply,
    undefined,
  );
  for (const body of [null, [], "text", {}, { type: "later" }]) {
    assertEquals(deliver(body).reply, ignored);
  }
});

Deno.test("invalid settings are refused", () => {
  for (
    const config of [
      { eventTypes: ["thread.unknown"] },
      { eventTypes: [] },
      { appUrl: "ftp://example.com" },
      { eventType: ["gap"] },
    ]
  ) {
    assertEquals(webhook.configSchema.safeParse(config).success, false);
  }
});
