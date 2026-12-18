// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { z } from "npm:zod@4.6.7";
import { HexCommandError, HexError, HexTransportError } from "./_lib/errors.ts";
import type { CliResult } from "./_lib/cli.ts";
import type { JsonValue } from "./_lib/schemas.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./hex.ts";

const { methods, resources } = behavior;

const ok = (
  value: JsonValue,
  extra: Partial<CliResult> = {},
): CliResult => {
  const text = z.string().safeParse(value);
  return {
    code: 0,
    stdout: text.success ? text.data : JSON.stringify(value),
    stderr: "",
    ...extra,
  };
};

const meeting = {
  application: "Microsoft Teams",
  duration_ms: 120_000,
  id: "m-1",
  in_progress: false,
  status: "complete",
  timestamp_ms: 1_766_000_000_000,
  title: "Planning call",
  transcript_source: "final",
  warnings: [],
};
const liveMeeting = {
  ...meeting,
  id: "m-2",
  in_progress: true,
  status: "recording",
  timestamp_ms: 1_766_100_000_000,
  title: "Standup",
  transcript_source: "rolling",
};

const showReply = {
  version: 1,
  meeting,
  entries: [{
    source: "system",
    start_ms: 0,
    end_ms: 1_500,
    text: "Hello there.",
  }],
  chapters: [{
    number: 1,
    start_ms: 0,
    end_ms: 120_000,
    title: "Intro",
    summary: "The call opens.",
  }],
  notes: {
    generated_at_ms: 1_766_000_120_000,
    summary: "A short planning call.",
    title: "Planning call",
  },
};

const manifest = {
  schema_version: 1,
  id: "m-1",
  title: "Planning call",
  status: "complete",
  created_at_ms: 1_766_000_000_000,
  ended_at_ms: 1_766_000_120_000,
  duration_ms: 120_000,
  system: {
    file: "system.wav",
    sample_rate: 16_000,
    first_pts_us: null,
    last_pts_us: null,
    first_arrival_us: 200_000,
    samples: 1_920_000,
    dropped_packets: 0,
  },
  microphone: {
    file: "microphone.wav",
    sample_rate: 16_000,
    first_pts_us: 10,
    last_pts_us: null,
    first_arrival_us: 150_000,
    samples: 1_919_500,
    dropped_packets: 3,
    gaps: [{ start_ms: 1_000, duration_ms: 50 }],
    warning: "digital_silence",
  },
  retention_applies: true,
  calendar: { title: "Planning", attendees: ["Alex", "Sam"] },
  extra_field: "ignored",
};

type ManifestFixture =
  | typeof manifest
  | (Omit<typeof manifest, "calendar"> & { calendar: null });

async function tempMeetings(
  manifestValue: ManifestFixture = manifest,
  meetingId = "m-1",
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await Deno.makeTempDir({ prefix: "hex-test-" });
  const meetingDir = `${dir}/${meetingId}`;
  await Deno.mkdir(meetingDir, { recursive: true });
  await Deno.writeTextFile(
    `${meetingDir}/manifest.json`,
    JSON.stringify(manifestValue),
  );
  return {
    dir,
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("list stores meetings and the meeting in progress", async () => {
  const reply = {
    version: 1,
    meetings: [liveMeeting, meeting],
    skipped: [],
    truncated: true,
  };
  const { ctx, requests, written } = setup([ok(reply)]);
  const args = methods.list.arguments.parse({});
  await methods.list.execute(args, ctx);
  assertEquals(requests[0].args, [
    "meetings",
    "list",
    "--json",
    "--limit",
    "200",
  ]);
  assertEquals(requests[0].bin, "/Applications/Hex.app/Contents/MacOS/hex");
  const [meetingsWrite, liveWrite] = written();
  assertEquals(meetingsWrite.name, "meetings");
  assertEquals(meetingsWrite.specName, "meetings");
  const storedMeetings = resources.meetings.schema.parse(meetingsWrite.data);
  assertEquals(storedMeetings.meetings.length, 2);
  assertEquals(storedMeetings.truncated, true);
  assertEquals(liveWrite.name, "live");
  assertEquals(liveWrite.specName, "live");
  const live = resources.live.schema.parse(liveWrite.data);
  assertEquals(
    [live.id, live.title, live.startedAtMs],
    ["m-2", "Standup", 1_766_100_000_000],
  );
});

Deno.test("list passes limit, since, and until to hex", async () => {
  const { ctx, requests } = setup([
    ok({ version: 1, meetings: [meeting], skipped: [], truncated: false }),
  ]);
  const args = methods.list.arguments.parse({
    limit: 50,
    since: "2026-12-01",
    until: "2026-12-18",
  });
  await methods.list.execute(args, ctx);
  assertEquals(requests[0].args, [
    "meetings",
    "list",
    "--json",
    "--limit",
    "50",
    "--since",
    "2026-12-01",
    "--until",
    "2026-12-18",
  ]);
});

Deno.test("list refuses a limit Hex would reject", () => {
  for (const limit of [0, 201]) {
    assertEquals(methods.list.arguments.safeParse({ limit }).success, false);
  }
});

Deno.test("live is empty when no meeting is in progress", async () => {
  const { ctx, written } = setup([
    ok({ version: 1, meetings: [meeting], skipped: [], truncated: false }),
  ]);
  await methods.list.execute(methods.list.arguments.parse({}), ctx);
  const live = resources.live.schema.parse(written()[1].data);
  assertEquals([live.id, live.title, live.startedAtMs], [null, null, null]);
});

Deno.test("show stores entries, chapters, recording folder, and manifest", async () => {
  const { dir, cleanup } = await tempMeetings();
  try {
    const { ctx, requests, written } = setup([ok(showReply)], {
      globals: { meetingsDir: dir },
    });
    await methods.show.execute(
      methods.show.arguments.parse({ meetingId: "m-1" }),
      ctx,
    );
    assertEquals(requests[0].args, [
      "meetings",
      "show",
      "--json",
      "--",
      "m-1",
    ]);
    const [{ name, specName, data }] = written();
    assertEquals(name, "show-m-1");
    assertEquals(specName, "show");
    const stored = resources.show.schema.parse(data);
    assertEquals(stored.meeting.id, "m-1");
    assertEquals(stored.entries[0], {
      source: "system",
      start_ms: 0,
      end_ms: 1_500,
      text: "Hello there.",
    });
    assertEquals(stored.chapters[0].title, "Intro");
    assertEquals(stored.notes?.title, "Planning call");
    assertEquals(stored.recordingDir, `${dir}/m-1`);
    assertEquals(stored.manifest.created_at_ms, 1_766_000_000_000);
    assertEquals(stored.manifest.ended_at_ms, 1_766_000_120_000);
    assertEquals(stored.manifest.retention_applies, true);
    assertEquals(stored.manifest.calendar, {
      title: "Planning",
      attendees: ["Alex", "Sam"],
    });
    assertEquals(stored.manifest.audio.system, {
      file: "system.wav",
      path: `${dir}/m-1/system.wav`,
      sample_rate: 16_000,
      first_pts_us: null,
      last_pts_us: null,
      first_arrival_us: 200_000,
      samples: 1_920_000,
      dropped_packets: 0,
      gaps: [],
      warning: null,
    });
    assertEquals(stored.manifest.audio.microphone, {
      file: "microphone.wav",
      path: `${dir}/m-1/microphone.wav`,
      sample_rate: 16_000,
      first_pts_us: 10,
      last_pts_us: null,
      first_arrival_us: 150_000,
      samples: 1_919_500,
      dropped_packets: 3,
      gaps: [{ start_ms: 1_000, duration_ms: 50 }],
      warning: "digital_silence",
    });
  } finally {
    await cleanup();
  }
});

Deno.test("show names the record after Hex's full meeting id", async () => {
  const { dir, cleanup } = await tempMeetings();
  try {
    const { ctx, written } = setup([ok(showReply)], {
      globals: { meetingsDir: dir },
    });
    await methods.show.execute(
      methods.show.arguments.parse({ meetingId: "latest" }),
      ctx,
    );
    assertEquals(written()[0].name, "show-m-1");
  } finally {
    await cleanup();
  }
});

Deno.test("show works without notes or calendar", async () => {
  const { dir, cleanup } = await tempMeetings({
    ...manifest,
    calendar: null,
  });
  try {
    const { ctx, written } = setup([
      ok({ ...showReply, notes: null }),
    ], { globals: { meetingsDir: dir } });
    await methods.show.execute(
      methods.show.arguments.parse({ meetingId: "m-1" }),
      ctx,
    );
    const stored = resources.show.schema.parse(written()[0].data);
    assertEquals(stored.notes, null);
    assertEquals(stored.manifest.calendar, null);
  } finally {
    await cleanup();
  }
});

Deno.test("show accepts a reply without chapters, as older meetings give", async () => {
  const { dir, cleanup } = await tempMeetings();
  try {
    const { chapters: _chapters, ...withoutChapters } = showReply;
    const { ctx, written } = setup([ok(withoutChapters)], {
      globals: { meetingsDir: dir },
    });
    await methods.show.execute(
      methods.show.arguments.parse({ meetingId: "m-1" }),
      ctx,
    );
    const stored = resources.show.schema.parse(written()[0].data);
    assertEquals(stored.chapters, []);
  } finally {
    await cleanup();
  }
});

Deno.test("show fails cleanly when the recording folder has no manifest", async () => {
  const dir = await Deno.makeTempDir({ prefix: "hex-test-" });
  try {
    const { ctx, written } = setup([ok(showReply)], {
      globals: { meetingsDir: dir },
    });
    await assertRejects(
      () =>
        methods.show.execute(
          methods.show.arguments.parse({ meetingId: "m-1" }),
          ctx,
        ),
      HexError,
      "No manifest.json",
    );
    assertEquals(written(), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("search stores the command's printed output", async () => {
  const output = "2 matching passages for roadmap in 1 meetings.\n- m-1\n";
  const { ctx, requests, written } = setup([ok(output)]);
  await methods.search.execute(
    methods.search.arguments.parse({ query: "roadmap", limit: 25 }),
    ctx,
  );
  assertEquals(requests[0].args, [
    "meetings",
    "search",
    "--limit",
    "25",
    "--",
    "roadmap",
  ]);
  const [{ name, specName, data }] = written();
  assertEquals([name, specName], ["search", "search"]);
  const stored = resources.search.schema.parse(data);
  assertEquals([stored.query, stored.limit, stored.output], [
    "roadmap",
    25,
    output,
  ]);
});

Deno.test("search defaults to ten passages", async () => {
  const { ctx, requests } = setup([ok("0 matching passages.\n")]);
  await methods.search.execute(
    methods.search.arguments.parse({ query: "roadmap" }),
    ctx,
  );
  assertEquals(requests[0].args, [
    "meetings",
    "search",
    "--limit",
    "10",
    "--",
    "roadmap",
  ]);
});

Deno.test("settings lists all settings or gets one prefix", async (t) => {
  const reply = {
    version: 6,
    status: "settings",
    settings: [
      {
        key: "meetings.retention",
        value: "week",
        kind: "choice",
        choices: ["day", "week", "month", "forever"],
        writable: true,
        about: "How long meetings are kept.",
        available: true,
      },
      {
        key: "meetings.calendar.connected",
        value: false,
        kind: "bool",
        writable: false,
        about: "Whether calendar access is connected.",
        available: true,
      },
    ],
  };
  const cases = [
    [{}, ["settings", "list", "--json"], null],
    [
      { prefix: "meetings" },
      ["settings", "get", "--json", "--", "meetings"],
      "meetings",
    ],
  ] as const;
  for (const [input, command, prefix] of cases) {
    await t.step(JSON.stringify(input), async () => {
      const { ctx, requests, written } = setup([ok(reply)]);
      await methods.settings.execute(
        methods.settings.arguments.parse(input),
        ctx,
      );
      assertEquals(requests[0].args, [...command]);
      const [{ name, specName, data }] = written();
      assertEquals([name, specName], ["settings", "settings"]);
      const stored = resources.settings.schema.parse(data);
      assertEquals(stored.prefix, prefix);
      assertEquals(stored.settings[0].key, "meetings.retention");
      assertEquals(stored.settings[0].value, "week");
      assertEquals(stored.settings[1].value, false);
    });
  }
});

Deno.test("status stores the versioned reply", async () => {
  const reply = {
    version: 6,
    status: "status",
    app_version: "3.7.0",
    pid: 1234,
    memory_footprint_bytes: 1_000_000,
    listener: { running: true, status: "listening" },
    capture: { state: "idle", recording: null, pending_jobs: 0 },
    meeting: {
      state: "recording",
      id: "m-2",
      title: "Standup",
      elapsed_seconds: 12,
    },
    model: {
      id: "parakeet",
      name: "Parakeet",
      language: "en",
      installed: true,
      preparing: null,
      downloaded_bytes: 0,
      error: null,
      backend: null,
      fallback: null,
    },
    features: {
      meetings: true,
      release_microphone_while_idle: true,
      history_retention: "week",
    },
    permissions: {
      ready: true,
      microphone: "ready",
      accessibility: "ready",
      transcription_model: true,
    },
    window: { open: true, pane: "settings" },
    update: "available",
    labs: ["screenshots"],
    capabilities: { meetings: true, calendar: true },
  };
  const { ctx, requests, written } = setup([ok(reply)]);
  await methods.status.execute(methods.status.arguments.parse({}), ctx);
  assertEquals(requests[0].args, ["status", "--json"]);
  const [{ name, specName, data }] = written();
  assertEquals([name, specName], ["status", "status"]);
  const stored = resources.status.schema.parse(data);
  assertEquals(stored.app_version, "3.7.0");
  assertEquals(stored.meeting?.state, "recording");
  assertEquals(stored.capabilities.meetings, true);
});

Deno.test("screenshot records the path Hex printed", async () => {
  const { ctx, requests, written } = setup([ok("/tmp/hex-shot.png\n")]);
  await methods.screenshot.execute(methods.screenshot.arguments.parse({}), ctx);
  assertEquals(requests[0].args, ["screenshot"]);
  const [{ name, specName, data }] = written();
  assertEquals([name, specName], ["screenshot", "screenshot"]);
  const stored = resources.screenshot.schema.parse(data);
  assertEquals(stored.path, "/tmp/hex-shot.png");
});

Deno.test("screenshot refuses empty output", async () => {
  const { ctx, written } = setup([ok("")]);
  await assertRejects(
    () =>
      methods.screenshot.execute(methods.screenshot.arguments.parse({}), ctx),
    HexTransportError,
    "did not print a path",
  );
  assertEquals(written(), []);
});

Deno.test("command failures store nothing", async () => {
  const { ctx, written } = setup([
    ok("", { code: 3, stderr: "no listener" }),
  ]);
  await assertRejects(
    () => methods.list.execute(methods.list.arguments.parse({}), ctx),
    HexCommandError,
    "isn't running",
  );
  assertEquals(written(), []);

  const refused = setup([ok("", { code: 1, stderr: "refused" })]);
  await assertRejects(
    () =>
      methods.status.execute(methods.status.arguments.parse({}), refused.ctx),
    HexCommandError,
    "refused",
  );
  assertEquals(refused.written(), []);
});

Deno.test("unreadable output stores nothing", async () => {
  const notJson = setup([ok("not json")]);
  await assertRejects(
    () => methods.list.execute(methods.list.arguments.parse({}), notJson.ctx),
    HexTransportError,
    "did not print JSON",
  );
  assertEquals(notJson.written(), []);

  const wrongReply = setup([ok({ version: 1, meetings: "no" })]);
  await assertRejects(
    () =>
      methods.list.execute(methods.list.arguments.parse({}), wrongReply.ctx),
    HexTransportError,
    "unexpected result",
  );
  assertEquals(wrongReply.written(), []);
});
