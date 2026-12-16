// SPDX-License-Identifier: MIT
import { assertEquals } from "jsr:@std/assert@1.0.14";
import {
  originOf,
  redactText,
  stripUrlCredentials,
  summarize,
  withoutUserInfo,
} from "./redact.ts";

Deno.test("credentials are removed from repository URLs", () => {
  const cases = [
    ["https://token@example.com/a", "https://example.com/a"],
    ["https://me:p@ss@example.com/a", "https://example.com/a"],
    ["https://example.com/@scope/a", "https://example.com/@scope/a"],
    ["ssh://git@example.com/a", "ssh://git@example.com/a"],
    ["ssh://git:pass@example.com:22/a", "ssh://git@example.com:22/a"],
    ["git@example.com:a/b.git", "git@example.com:a/b.git"],
  ];
  for (const [url, expected] of cases) {
    assertEquals(withoutUserInfo(url), expected);
  }
});

Deno.test("an origin leaves out everything that can hold a key", () => {
  assertEquals(
    originOf("https://k@example.com:8443/k?k#k"),
    "https://example.com:8443",
  );
  assertEquals(originOf("${MCP_URL}"), null);
  assertEquals(originOf("custom:secret"), null);
});

Deno.test("stripUrlCredentials removes userinfo, query, fragment, and T3 secret paths", () => {
  assertEquals(
    stripUrlCredentials(
      "https://u:p@t3.example.com/api/hooks/hook-1/secret-tok?x=1#y",
    ),
    "https://t3.example.com/api/hooks/hook-1/[redacted]",
  );
  assertEquals(
    stripUrlCredentials("https://t3.example.com/guest/share-tok"),
    "https://t3.example.com/guest/[redacted]",
  );
  assertEquals(
    stripUrlCredentials(
      "https://relay.t3.codes/v1/hooks/0123456789abcdef/task-1/relay-secret?x=1",
    ),
    "https://relay.t3.codes/v1/hooks/0123456789abcdef/task-1/[redacted]",
  );
  assertEquals(
    stripUrlCredentials("http://localhost:3000/dashboard?tab=1"),
    "http://localhost:3000/dashboard",
  );
});

Deno.test("redactText removes credentials and keeps ordinary prose", () => {
  const cases = [
    ["see https://u:p@example.com/a?k=v.", "see https://example.com/a"],
    [
      "post /api/hooks/task-1/secret-tok now",
      "post /api/hooks/task-1/[redacted] now",
    ],
    [
      "relay /v1/hooks/0123456789abcdef/task-1/relay-secret",
      "relay /v1/hooks/0123456789abcdef/task-1/[redacted]",
    ],
    [
      `use ${["whsec", "MfKQ9r8GKYqrTwjUPD8I"].join("_")}`,
      "use [redacted]",
    ],
    ['{"password": "correcthorse"}', '{"password": "[redacted]"}'],
    ["the bearer of news; token: none", "the bearer of news; token: none"],
    ["git@example.com:a/b.git", "git@example.com:a/b.git"],
  ];
  for (const [text, expected] of cases) {
    assertEquals(redactText(text), expected);
  }
});

Deno.test("a summary is redacted before it is cut", () => {
  assertEquals(summarize(" abcdef ", 4), "abc…");
  assertEquals(
    summarize(`ghp_${"a".repeat(40)} and more`, 12),
    "[redacted] …",
  );
});
