// SPDX-License-Identifier: MIT
/**
 * Drives the preview browser, mobile devices, terminals, and speech
 * recognition on a T3 Code server's machine.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import type { MethodResult } from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { stripUrlCredentials } from "./_lib/redact.ts";
import { JsonObject, type JsonRecord } from "./_lib/schemas.ts";
import {
  keepDeclared,
  recordName,
  rpcMethod,
  type ServerContext,
  storeSecret,
  withServer,
} from "./_lib/server.ts";
import { encodeRecording, type RecordingType } from "./_lib/voice.ts";

interface ThreadTarget {
  threadId: string;
}
interface DeviceTarget {
  hostId?: string;
  deviceId: string;
}
interface TerminalTarget extends ThreadTarget {
  terminalId: string;
}

// Named by a function so that the behavior below can refer to its own schemas.
function schemaOf(spec: string): z.ZodType<JsonRecord> {
  const resources: Record<string, { schema: z.ZodType<JsonRecord> }> =
    behavior.resources;
  return resources[spec].schema;
}

/** A browser tab, in the shape stored for it. */
const PreviewSession = z.object({
  tabId: z.string(),
  navStatus: z.object({
    _tag: z.string(),
    url: z.string().optional(),
    title: z.string().optional(),
    code: z.number().optional(),
    description: z.string().optional(),
  }),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  profileId: z.string().optional(),
  runtime: z.string().optional(),
  headless: z.boolean().optional(),
  updatedAt: z.string(),
});

const NavStatusWithUrl = z.looseObject({ url: z.string().min(1) });
const PreviewListReply = z.object({
  sessions: z.array(JsonObject).optional(),
});
const DeviceHostsReply = z.looseObject({
  hosts: z.array(z.unknown()).default([]),
  easHosts: z.array(z.unknown()).default([]),
  simlockHosts: z.array(z.unknown()).default([]),
});

/** Keep the server's own change time apart from when the record was stored. */
const withSourceTime = (reply: JsonRecord | null) => {
  const record = reply ?? {};
  return { ...record, sourceUpdatedAt: record.updatedAt };
};

/** Drop a page URL's query and fragment, which often hold tokens. */
function redactTab(tab: JsonRecord | null) {
  if (!tab) return {};
  const nav = NavStatusWithUrl.safeParse(tab.navStatus);
  if (!nav.success) return tab;
  return {
    ...tab,
    navStatus: { ...nav.data, url: stripUrlCredentials(nav.data.url) },
  };
}

/** Build a method for an RPC that replies with nothing; `keys` name its target. */
function act<K extends string>(tag: string, keys: K[]) {
  const pick = (args: { [key in K]?: string }) =>
    Object.fromEntries(
      keys.filter((key) => args[key] !== undefined)
        .map((key) => [key, args[key]]),
    );
  return rpcMethod(schemaOf, {
    tag,
    spec: "action",
    name: (args: { [key in K]?: string }) =>
      recordName(tag.replace(".", "-"), Object.values(pick(args)).join("-")),
    prepare: (_reply, args) => ({ action: tag, target: pick(args) }),
  });
}

/** Gather hosts, which T3 Code splits by kind for the sake of older clients. */
function mergeDeviceHosts(reply: JsonRecord | null) {
  const parsed = DeviceHostsReply.safeParse(reply);
  if (!parsed.success) return reply ?? {};
  const { hosts, easHosts, simlockHosts, ...rest } = parsed.data;
  return { ...rest, hosts: [...hosts, ...easHosts, ...simlockHosts] };
}

const deviceName = ({ hostId = "local", deviceId }: DeviceTarget): string =>
  recordName("device", `${hostId}-${deviceId}`);

const terminalName = (
  kind: string,
  { threadId, terminalId }: TerminalTarget,
): string => recordName(kind, `${threadId}-${terminalId}`);

/** A terminal's state, in the shape stored for it. */
const TerminalState = z.object({
  threadId: z.string(),
  terminalId: z.string(),
  cwd: z.string(),
  worktreePath: z.string().nullable(),
  status: z.string(),
  pid: z.number().nullable(),
  exitCode: z.number().nullable(),
  exitSignal: z.number().nullable(),
  label: z.string(),
  error: z.string().optional(),
  sourceUpdatedAt: z.string(),
  updatedAt: z.iso.datetime(),
});

function terminalOpen(
  { includeHistory, ...args }: TerminalTarget & { includeHistory?: boolean },
  ctx: ServerContext,
): Promise<MethodResult> {
  const tag = "terminal.open";
  return withServer(ctx, tag, async (server) => {
    const reply = await server.call(tag, args);
    const parsedReply = JsonObject.safeParse(reply);
    const record = keepDeclared(
      tag,
      TerminalState,
      withSourceTime(parsedReply.success ? parsedReply.data : null),
    );
    const name = terminalName("terminal", args);
    const handles = [await ctx.writeResource("terminal", name, record)];
    if (record.status === "error") {
      throw new T3CodeError(
        `Terminal ${args.terminalId} did not start. ${record.error ?? ""}`
          .trim(),
      );
    }
    if (includeHistory) {
      const history = await storeSecret(
        ctx,
        "terminalHistory",
        terminalName("terminal-history", args),
        keepDeclared(tag, schemaOf("terminalHistory"), reply),
        `Terminal ${args.terminalId} is open, but its output could not be stored.`,
      );
      handles.push(history);
    }
    return handles;
  });
}

const write = act("terminal.write", ["threadId", "terminalId"]);

function terminalWrite(
  { enter, data, ...args }: TerminalTarget & {
    enter?: boolean;
    data: string;
  },
  ctx: ServerContext,
): Promise<MethodResult> {
  const typed = { ...args, data: enter ? `${data}\r` : data };
  return write(typed, ctx);
}

function voiceStatus(
  _args: Record<string, never>,
  ctx: ServerContext,
): Promise<MethodResult> {
  const path = "/api/voice/status";
  return withServer(ctx, "voiceStatus", async (server) => {
    const reply = await server.httpJson(path);
    const record = keepDeclared(path, schemaOf("voice"), reply);
    return await ctx.writeResource("voice", "voice", record);
  });
}

function transcribe(
  { name, audio, mimeType, ...options }: {
    name: string;
    audio: string;
    mimeType: RecordingType;
    language: string;
    translateToEnglish: boolean;
  },
  ctx: ServerContext,
): Promise<MethodResult> {
  const path = "/api/voice/transcribe";
  const body = encodeRecording(audio, mimeType, options);
  return withServer(ctx, "transcribe", async (server) => {
    const reply = await server.httpJson(path, { method: "POST", body });
    const record = keepDeclared(path, schemaOf("transcript"), reply);
    return await ctx.writeResource(
      "transcript",
      recordName("transcript", name),
      record,
    );
  });
}

/** Drives previews, devices, terminals, and speech on the server's machine. */
export const behavior = {
  type: "@josh/t3code/host",
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
  globalArguments: z.object({
    url: z.url({ protocol: /^https?$/ }).describe(
      "T3 Code server address, such as https://t3.example.com. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .describe(
        "Access token from t3 auth session issue; use a vault reference. MCP tokens do not work here.",
      ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216).describe("Largest response to accept, in bytes."),
  }),
  resources: {
    preview: {
      description: "A preview browser tab; its URL has no query or fragment",
      schema: z.object({
        threadId: z.string(),
        ...PreviewSession.shape,
        sourceUpdatedAt: z.string(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    previews: {
      description: "A thread's preview browser tabs",
      schema: z.object({
        threadId: z.string(),
        sessions: z.array(PreviewSession),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    devices: {
      description: "Device hosts, devices, and the threads using them",
      schema: z.object({
        hostStatus: z.string(),
        hostStatusDetail: z.string().optional(),
        hostStatuses: z.record(
          z.string(),
          z.object({ status: z.string(), detail: z.string().optional() }),
        ),
        hosts: z.array(z.object({
          id: z.string(),
          label: z.string(),
          kind: z.string(),
          platforms: z.array(z.object({
            platform: z.string(),
            available: z.boolean(),
            reason: z.string().optional(),
          })),
          hubInstalled: z.boolean(),
          agentDeviceInstalled: z.boolean(),
        })),
        devices: z.array(z.object({
          hostId: z.string(),
          id: z.string(),
          platform: z.string(),
          name: z.string(),
          version: z.string(),
          booted: z.boolean(),
          physical: z.boolean(),
        })),
        sessions: z.array(z.object({
          threadId: z.string(),
          hostId: z.string(),
          deviceId: z.string(),
          platform: z.string(),
          openedAt: z.string(),
        })),
        agentAccessEnabled: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    deviceSession: {
      description: "A device opened in a thread",
      schema: z.object({
        threadId: z.string(),
        hostId: z.string(),
        deviceId: z.string().describe(
          "Can differ from the id given, when booting assigns a new one.",
        ),
        openedAs: z.string().optional(),
        platform: z.string(),
        openedAt: z.string(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    device: {
      description: "A device's settings and foreground app",
      schema: z.object({
        hostId: z.string(),
        deviceId: z.string(),
        settings: z.record(z.string(), z.unknown()),
        foregroundApp: z.object({
          id: z.string(),
          name: z.string().optional(),
          version: z.string().optional(),
        }).nullable(),
        readAt: z.string(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    terminal: {
      description: "A terminal's state, without its output",
      schema: TerminalState,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    terminalHistory: {
      description: "A terminal's recent output, stored as a secret",
      schema: z.object({
        threadId: z.string(),
        terminalId: z.string(),
        history: z.string().meta({ sensitive: true }),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
      garbageCollection: 3,
    },
    action: {
      description: "A request that T3 Code accepted without returning data",
      schema: z.object({
        action: z.string(),
        target: z.record(z.string(), z.unknown()),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    voice: {
      description: "The speech recognition model on the server's machine",
      schema: z.object({
        supported: z.boolean(),
        reason: z.string().optional(),
        state: z.string().optional().describe(
          "missing-model, ready, or transcribing.",
        ),
        modelId: z.string().optional(),
        model: z.string().optional(),
        supportsTranslation: z.boolean().optional(),
        supportsLanguageDetection: z.boolean().optional(),
        languages: z.array(z.string()).optional(),
        acceleration: z.string().optional(),
        modelLoadState: z.string().optional(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
      garbageCollection: 10,
    },
    transcript: {
      description: "The text of a recording",
      schema: z.object({
        text: z.string(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    previewList: {
      description: "Record a thread's browser tabs. Needs orchestration:read",
      kind: "list",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "preview.list",
        spec: "previews",
        name: ({ threadId }: ThreadTarget) => recordName("previews", threadId),
        prepare: (reply, { threadId }) => ({
          threadId,
          sessions: PreviewListReply.safeParse(reply).data?.sessions?.map(
            redactTab,
          ),
        }),
      }),
    },
    previewOpen: {
      description: "Open a browser tab in a thread. Needs preview:operate",
      kind: "create",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        pageUrl: z.string().trim().min(1).max(2_048).meta({ sensitive: true })
          .optional().describe(
            "Page to open, such as localhost:5173. A blank tab by default.",
          ),
        viewport: z.discriminatedUnion("_tag", [
          z.strictObject({ _tag: z.literal("fill") }),
          z.strictObject({
            _tag: z.literal("freeform"),
            width: z.number().int().min(240).max(3_840),
            height: z.number().int().min(240).max(3_840),
          }),
        ]).optional().describe(
          "Page size: fill the pane, or a fixed width and height.",
        ),
        profileId: z.string().min(1).max(64).optional().describe(
          "Browser profile to use, which keeps its own sign-ins.",
        ),
        runtime: z.enum(["desktop", "server"]).optional().describe(
          "server runs the tab without the desktop app.",
        ),
        colorScheme: z.enum(["system", "light", "dark"]).optional().describe(
          "Color scheme the page sees.",
        ),
        reveal: z.boolean().optional().describe(
          "Bring the tab into view in T3 Code.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "preview.open",
        spec: "preview",
        payload: ({ pageUrl, ...rest }: ThreadTarget & { pageUrl?: string }) =>
          pageUrl === undefined ? rest : { ...rest, url: pageUrl },
        name: ({ threadId }) => recordName("preview", threadId),
        prepare: (reply) => withSourceTime(redactTab(reply)),
      }),
    },
    previewClose: {
      description: "Close a thread's browser tabs. Needs preview:operate",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        tabId: z.string().min(1).max(128).optional().describe(
          "Close only this tab. Every tab by default.",
        ),
      }),
      execute: act("preview.close", ["threadId", "tabId"]),
    },
    deviceList: {
      description:
        "Record simulators, emulators, and phones, with the ids other methods need. Needs orchestration:read",
      // Not a read: it can start device support or reconnect a host.
      kind: "action",
      arguments: z.object({
        inspectOnly: z.boolean().optional().describe(
          "Report what is known without starting device support.",
        ),
        retryHostId: z.string().min(1).max(128).optional().describe(
          "Reconnect this host first. Needs orchestration:operate.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "device.list",
        spec: "devices",
        prepare: mergeDeviceHosts,
      }),
    },
    deviceDetail: {
      description:
        "Record a device's settings and open app. Needs orchestration:read",
      kind: "read",
      arguments: z.object({
        hostId: z.string().min(1).max(128).optional().describe(
          "Machine the device is on, from deviceList. Defaults to the server's own.",
        ),
        deviceId: z.string().min(1).max(256).describe(
          "Device id, from deviceList.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "device.detail",
        spec: "device",
        name: deviceName,
      }),
    },
    deviceOpen: {
      description:
        "Open a device in a thread, booting it if needed. A cloud device bills its account until closed. Needs orchestration:operate",
      kind: "create",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        hostId: z.string().min(1).max(128).optional().describe(
          "Machine the device is on, from deviceList. Defaults to the server's own.",
        ),
        deviceId: z.string().min(1).max(256).describe(
          "Device id, from deviceList.",
        ),
        platform: z.enum(["ios", "android"]).describe(
          "The device's platform, from deviceList.",
        ),
        boot: z.boolean().optional().describe("True by default."),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "device.open",
        spec: "deviceSession",
        name: ({ threadId, deviceId }: ThreadTarget & DeviceTarget) =>
          recordName("device-session", `${threadId}-${deviceId}`),
      }),
    },
    deviceClose: {
      description: "Detach devices from a thread. Needs orchestration:operate",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        hostId: z.string().min(1).max(128).optional().describe(
          "Machine the device is on, from deviceList. Defaults to the server's own.",
        ),
        deviceId: z.string().min(1).max(256).optional().describe(
          "Close only this device. Every device in the thread by default.",
        ),
        shutdown: z.boolean().optional().describe(
          "Also turn the device off.",
        ),
      }),
      execute: act("device.close", ["threadId", "hostId", "deviceId"]),
    },
    deviceShutdown: {
      description: "Turn a device off. Needs orchestration:operate",
      kind: "action",
      arguments: z.object({
        hostId: z.string().min(1).max(128).optional().describe(
          "Machine the device is on, from deviceList. Defaults to the server's own.",
        ),
        deviceId: z.string().min(1).max(256).describe(
          "Device id, from deviceList.",
        ),
        platform: z.enum(["ios", "android"]).describe(
          "The device's platform, from deviceList.",
        ),
      }),
      execute: act("device.shutdown", ["hostId", "deviceId"]),
    },
    deviceAction: {
      description:
        "Change a device's settings or control an app. Needs orchestration:operate",
      kind: "action",
      arguments: z.object({
        hostId: z.string().min(1).max(128).optional().describe(
          "Machine the device is on, from deviceList. Defaults to the server's own.",
        ),
        deviceId: z.string().min(1).max(256).describe(
          "Device id, from deviceList.",
        ),
        action: z.discriminatedUnion("type", [
          z.strictObject({
            type: z.literal("setAppearance"),
            value: z.enum(["light", "dark"]),
          }),
          z.strictObject({
            type: z.literal("setTextSize"),
            value: z.enum(["small", "default", "large", "extra-large"]),
          }),
          z.strictObject({
            type: z.literal("setToggle"),
            setting: z.enum([
              "reduceMotion",
              "increaseContrast",
              "reduceTransparency",
              "showBorders",
              "voiceOver",
              "networkEnabled",
            ]),
            value: z.boolean(),
          }),
          z.strictObject({
            type: z.literal("setLiquidGlass"),
            value: z.enum(["clear", "tinted"]),
          }),
          z.strictObject({
            type: z.literal("setColorFilter"),
            value: z.enum([
              "none",
              "grayscale",
              "red-green",
              "green-red",
              "blue-yellow",
            ]),
          }),
          z.strictObject({
            type: z.literal("setOrientation"),
            value: z.enum([
              "portrait",
              "landscape_left",
              "portrait_upside_down",
              "landscape_right",
            ]),
          }),
          z.strictObject({
            type: z.literal("setLocation"),
            latitude: z.number().min(-90).max(90),
            longitude: z.number().min(-180).max(180),
          }),
          z.strictObject({ type: z.literal("clearLocation") }),
          z.strictObject({
            type: z.literal("setPermission"),
            appId: z.string().trim().min(1),
            permission: z.enum([
              "camera",
              "microphone",
              "photos",
              "contacts",
              "calendar",
              "reminders",
              "location",
              "notifications",
              "motion",
              "media-library",
              "faceid",
            ]),
            decision: z.enum(["grant", "revoke", "reset"]),
          }),
          z.strictObject({
            type: z.literal("openUrl"),
            url: z.string().trim().min(1).meta({ sensitive: true }),
          }),
          z.strictObject({
            type: z.literal("launchApp"),
            appId: z.string().trim().min(1),
          }),
          z.strictObject({
            type: z.literal("terminateApp"),
            appId: z.string().trim().min(1),
          }),
          z.strictObject({ type: z.literal("shake") }),
          z.strictObject({
            type: z.literal("sendPush"),
            appId: z.string().trim().min(1),
            payload: z.union([
              z.string(),
              z.record(z.string(), z.unknown()),
            ]),
          }),
        ]).describe(
          "One change, named by type, such as {type: setAppearance, value: dark}.",
        ),
      }),
      execute: rpcMethod(schemaOf, {
        tag: "device.action",
        spec: "device",
        name: deviceName,
        payload: (
          { action, ...target }: DeviceTarget & { action: object },
        ) => ({
          ...target,
          ...action,
        }),
      }),
    },
    terminalOpen: {
      description:
        "Start a terminal in a thread, or record the one already open. Needs terminal:operate",
      kind: "create",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        terminalId: z.string().trim().min(1).max(128).default("term-1")
          .describe("Any id you choose; reuse it to reach the same terminal."),
        cwd: z.string().trim().min(1).describe("Folder on the server."),
        worktreePath: z.string().trim().min(1).optional().describe(
          "Worktree the terminal belongs to.",
        ),
        cols: z.number().int().min(1).max(1_000).optional().describe(
          "Width in characters.",
        ),
        rows: z.number().int().min(1).max(500).optional().describe(
          "Height in lines.",
        ),
        env: z.record(
          z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128),
          z.string().max(8_192),
        ).meta({ sensitive: true }).optional().describe(
          "Extra environment variables.",
        ),
        stopOnSettle: z.boolean().optional().describe(
          "Stop the terminal when its thread is settled.",
        ),
        includeHistory: z.boolean().default(false).describe(
          "Also store the terminal's recent output as a secret, which needs a vault.",
        ),
      }),
      execute: terminalOpen,
    },
    terminalWrite: {
      description:
        "Type into a terminal, which runs whatever is entered. Needs terminal:operate",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        terminalId: z.string().trim().min(1).max(128).default("term-1")
          .describe("The id given to terminalOpen."),
        data: z.string().min(1).max(65_535).meta({ sensitive: true })
          .describe("Text to type. It is sent, but never stored."),
        enter: z.boolean().default(false).describe(
          "Press Enter after the text.",
        ),
      }),
      execute: terminalWrite,
    },
    terminalClose: {
      description:
        "Stop a thread's terminals and what runs in them. Needs terminal:operate",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        terminalId: z.string().trim().min(1).max(128).optional().describe(
          "Close only this terminal. Every terminal in the thread by default.",
        ),
        deleteHistory: z.boolean().optional().describe(
          "Also delete the terminal's saved output.",
        ),
      }),
      execute: act("terminal.close", ["threadId", "terminalId"]),
    },
    voiceStatus: {
      description:
        "Record whether speech recognition is ready. Needs orchestration:operate",
      kind: "read",
      arguments: z.object({}),
      execute: voiceStatus,
    },
    transcribe: {
      description:
        "Turn a recording into text on the server's machine. Needs orchestration:operate",
      kind: "action",
      arguments: z.object({
        name: z.string().trim().min(1).default("latest").describe(
          "Names the stored transcript.",
        ),
        audio: z.base64().min(1).meta({ sensitive: true }).describe(
          "The recording in base64: 16 kHz, mono, 16-bit.",
        ),
        mimeType: z.enum(["audio/wav", "audio/pcm"]).default("audio/wav")
          .describe("audio/pcm is the samples alone, little-endian."),
        language: z.string().min(2).max(16).default("auto").describe(
          "Language code such as en, or auto.",
        ),
        translateToEnglish: z.boolean().default(false).describe(
          "Return English, whatever the language.",
        ),
      }),
      execute: transcribe,
    },
  },
};
rejectUnknownArguments(behavior);
