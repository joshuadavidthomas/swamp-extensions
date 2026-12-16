// SPDX-License-Identifier: MIT
import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.14";
import { T3CodeError } from "./_lib/errors.ts";
import type { HttpRequest } from "./_lib/rpc.ts";
import type { JsonRecord } from "./_lib/schemas.ts";
import { type ServerReplies, setupServer } from "./_lib/test_support.ts";
import { encodeRecording } from "./_lib/voice.ts";
import { behavior } from "./host.ts";

const { methods, resources } = behavior;

/** Run a method with parsed arguments and check its records against the schemas. */
async function run(
  name: keyof typeof methods,
  args: JsonRecord,
  replies: ServerReplies,
  withoutVaultFor?: string,
) {
  const harness = setupServer(replies, withoutVaultFor);
  // deno-lint-ignore no-explicit-any
  const method = methods[name] as any;
  const error: Error | undefined = await method.execute(
    method.arguments.parse(args),
    harness.ctx,
  ).then(() => undefined, (cause: Error) => cause);
  const written = harness.written();
  for (const { specName, data } of written) {
    resources[specName as keyof typeof resources].schema.parse(data);
  }
  return { ...harness, written, error };
}

const tab = {
  threadId: "thread-1",
  tabId: "tab-1",
  navStatus: {
    _tag: "Success",
    url: "https://me:pw@app.example.com/login?token=hunter2#frag",
    title: "App",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "now",
};

Deno.test("preview records drop the query and credentials of a URL", async () => {
  const pageUrl = "app.example.com?token=hunter2";
  const args = { threadId: "thread-1", pageUrl };
  const opened = await run("previewOpen", args, { "preview.open": tab });
  const { payload } = opened.calls[0];
  assertEquals(payload, { threadId: "thread-1", url: pageUrl });
  assertEquals(opened.written[0].name, "preview-thread-1");
  const stored = opened.written[0].data as typeof tab & {
    sourceUpdatedAt: string;
  };
  assertEquals(stored.navStatus.url, "https://app.example.com/login");
  assertEquals(stored.sourceUpdatedAt, "now");

  const idle = { ...tab, tabId: "tab-2", navStatus: { _tag: "Idle" } };
  const listed = await run("previewList", { threadId: "thread-1" }, {
    "preview.list": { sessions: [tab, idle], serverEpoch: "e", revision: 1 },
  });
  const { sessions } = listed.written[0].data as { sessions: typeof tab[] };
  assertEquals(sessions.map(({ tabId }) => tabId), ["tab-1", "tab-2"]);
  for (const { written } of [opened, listed]) {
    assertEquals(/hunter2|pw@/.test(JSON.stringify(written)), false);
  }
});

Deno.test("requests without a reply record what they acted on", async (t) => {
  const cases: [
    keyof typeof methods,
    string,
    JsonRecord,
    string,
    JsonRecord,
  ][] = [
    [
      "previewClose",
      "preview.close",
      { threadId: "t", tabId: "a" },
      "preview-close-t-a",
      { threadId: "t", tabId: "a" },
    ],
    [
      "deviceClose",
      "device.close",
      { threadId: "t", shutdown: true },
      "device-close-t",
      { threadId: "t" },
    ],
    [
      "deviceShutdown",
      "device.shutdown",
      { deviceId: "d", platform: "ios" },
      "device-shutdown-d",
      { deviceId: "d" },
    ],
    [
      "terminalClose",
      "terminal.close",
      { threadId: "t", deleteHistory: true },
      "terminal-close-t",
      { threadId: "t" },
    ],
  ];
  for (const [method, tag, args, record, target] of cases) {
    await t.step(method, async () => {
      const { calls, written } = await run(method, args, { [tag]: null });
      assertEquals(calls, [{ kind: "call", target: tag, payload: args }]);
      const { updatedAt: _, ...data } = written[0].data;
      assertEquals(written[0].name, record);
      assertEquals(data, { action: tag, target });
    });
  }
});

Deno.test("device hosts of every kind are listed together", async () => {
  const host = (id: string, kind: string) => ({
    id,
    label: id,
    kind,
    platforms: [{ platform: "ios", available: true }],
    hubInstalled: true,
    agentDeviceInstalled: true,
  });
  const { calls, written } = await run("deviceList", { inspectOnly: true }, {
    "device.list": {
      hostStatus: "ready",
      hostStatuses: { local: { status: "ready" } },
      devices: [],
      sessions: [],
      onboardingCompleted: true,
      agentAccessEnabled: true,
      hubBasePath: "/hub",
      revision: 1,
      hosts: [host("local", "local")],
      easHosts: [host("expo", "eas")],
    },
  });
  assertEquals(calls[0].payload, { inspectOnly: true });
  const { hosts } = written[0].data as { hosts: { id: string }[] };
  assertEquals(hosts.map(({ id }) => id), ["local", "expo"]);
});

const detail = {
  hostId: "local",
  deviceId: "d",
  settings: { appearance: "dark" },
  foregroundApp: null,
  readAt: "now",
};

Deno.test("a device action is sent flat and records the new settings", async () => {
  const action = { type: "setAppearance", value: "dark" };
  const acted = await run("deviceAction", { deviceId: "d", action }, {
    "device.action": detail,
  });
  assertEquals(acted.calls[0].payload, { deviceId: "d", ...action });
  const read = await run("deviceDetail", { deviceId: "d" }, {
    "device.detail": detail,
  });
  assertEquals(read.calls[0].payload, { deviceId: "d" });
  for (const { written } of [acted, read]) {
    assertEquals(written[0].name, "device-local-d");
  }
  const bad = { deviceId: "d", action: { type: "setAppearance", value: "x" } };
  assertEquals(methods.deviceAction.arguments.safeParse(bad).success, false);
});

Deno.test("an opened device is recorded with its final id", async () => {
  const args = { threadId: "t", deviceId: "pixel", platform: "android" };
  const { written } = await run("deviceOpen", args, {
    "device.open": {
      threadId: "t",
      hostId: "local",
      deviceId: "emulator-5554",
      openedAs: "pixel",
      platform: "android",
      openedAt: "now",
    },
  });
  assertEquals(written[0].name, "device-session-t-pixel");
  assertEquals(written[0].data.deviceId, "emulator-5554");
});

const terminal = {
  threadId: "t",
  terminalId: "term-1",
  cwd: "/w",
  worktreePath: null,
  status: "running",
  pid: 10,
  history: "$ export TOKEN=hunter2",
  exitCode: null,
  exitSignal: null,
  label: "zsh",
  updatedAt: "now",
};
const open = { threadId: "t", cwd: "/w" };

Deno.test("terminal output is kept only when asked for, as a secret", async () => {
  const replies = { "terminal.open": terminal };
  const env = { TOKEN: "hunter2" };
  const plain = await run("terminalOpen", { ...open, env }, replies);
  assertEquals(plain.calls[0].payload, { ...open, env, terminalId: "term-1" });
  assertEquals(plain.written.map(({ name }) => name), ["terminal-t-term-1"]);
  assertEquals(JSON.stringify(plain.written).includes("hunter2"), false);

  const args = { ...open, includeHistory: true };
  const kept = await run("terminalOpen", args, replies);
  const [state, history] = kept.written;
  assertEquals(JSON.stringify(state).includes("hunter2"), false);
  assertEquals(history.specName, "terminalHistory");
  assertEquals(history.data.history, terminal.history);

  const failed = await run("terminalOpen", args, replies, "terminalHistory");
  assertEquals(failed.error instanceof T3CodeError, true);
  assertEquals(Deno.inspect(failed.error).includes("hunter2"), false);
  assertEquals(failed.written.length, 1);
});

Deno.test("a terminal that did not start fails after it is stored", async () => {
  const { written, error } = await run("terminalOpen", open, {
    "terminal.open": { ...terminal, status: "error", error: "No shell." },
  });
  assertEquals(error?.message, "Terminal term-1 did not start. No shell.");
  assertEquals(written.length, 1);
});

Deno.test("typed text is sent but never stored", async () => {
  const replies = { "terminal.write": undefined };
  const typed = { threadId: "t", data: "hunter2" };
  const raw = await run("terminalWrite", typed, replies);
  assertEquals(raw.calls[0].payload, { ...typed, terminalId: "term-1" });
  const entered = await run(
    "terminalWrite",
    { ...typed, enter: true },
    replies,
  );
  assertEquals(entered.calls[0].payload, {
    ...typed,
    terminalId: "term-1",
    data: "hunter2\r",
  });
  for (const { written } of [raw, entered]) {
    assertEquals(written[0].name, "terminal-write-t-term-1");
    assertEquals(JSON.stringify(written).includes("hunter2"), false);
  }
});

Deno.test("voice status covers servers with and without speech", async () => {
  const path = "/api/voice/status";
  for (
    const reply of [
      { supported: false, reason: "Unsupported platform." },
      { supported: true, state: "ready", modelId: "m", model: "M", size: 1 },
    ]
  ) {
    const { calls, written } = await run("voiceStatus", {}, { [path]: reply });
    assertEquals(calls[0], { kind: "http", target: path, payload: undefined });
    assertEquals(written[0].data.supported, reply.supported);
  }
});

const SAMPLES = [1, 2, 3, 4];
const base64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const u16 = (n: number) => [n & 255, n >> 8];
const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
const ascii = (text: string) => [...new TextEncoder().encode(text)];

/** A WAV file with an odd-sized metadata chunk before its samples. */
function wav(rate = 16_000, dataSize = SAMPLES.length): string {
  return base64([
    ...ascii("RIFF"),
    ...u32(0),
    ...ascii("WAVE"),
    ...ascii("fmt "),
    ...u32(16),
    ...u16(1),
    ...u16(1),
    ...u32(rate),
    ...u32(rate * 2),
    ...u16(2),
    ...u16(16),
    ...ascii("LIST"),
    ...u32(3),
    ...[9, 9, 9, 0],
    ...ascii("data"),
    ...u32(dataSize),
    ...SAMPLES,
  ]);
}

/** Read a framed recording as T3 Code's decodeSpeechPcmRequestRaw does. */
function decode(body: Uint8Array<ArrayBuffer>) {
  const header = new DataView(body.buffer).getUint32(0, true);
  const length = header - 0x8000_0000;
  return {
    options: JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length))),
    samples: [...body.subarray(4 + length)],
  };
}

Deno.test("a recording is framed as 16-bit samples with its options", async () => {
  const path = "/api/voice/transcribe";
  const { calls, written } = await run("transcribe", {
    name: "Note 1",
    audio: wav(),
    language: "en",
  }, { [path]: { text: "Hello." } });
  assertEquals(calls[0].target, path);
  const { method, body } = calls[0].payload as HttpRequest;
  assertEquals(method, "POST");
  assertEquals(decode(body!), {
    samples: SAMPLES,
    options: {
      speechLanguage: "en",
      speechTranslateToEnglish: false,
      speechCustomWords: [],
      speechRemoveFillerWords: true,
      speechSilenceFiltering: true,
    },
  });
  assertEquals(written[0].name, "transcript-note-1");
  assertEquals(written[0].data.text, "Hello.");
});

Deno.test("raw samples and streamed WAV files are accepted", () => {
  const options = { language: "auto", translateToEnglish: false };
  const raw = encodeRecording(base64(SAMPLES), "audio/pcm", options);
  assertEquals(decode(raw).samples, SAMPLES);
  const streamed = encodeRecording(wav(16_000, -1), "audio/wav", options);
  assertEquals(decode(streamed).samples, SAMPLES);
});

Deno.test("recordings T3 Code would misread are refused", () => {
  const options = { language: "auto", translateToEnglish: false };
  for (const audio of [wav(44_100), base64(SAMPLES), base64([])]) {
    assertThrows(
      () => encodeRecording(audio, "audio/wav", options),
      T3CodeError,
      "16 kHz mono",
    );
  }
  assertThrows(
    () => encodeRecording(base64([1, 2, 3]), "audio/pcm", options),
    T3CodeError,
    "no complete 16-bit samples",
  );
});
