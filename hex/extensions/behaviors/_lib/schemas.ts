// SPDX-License-Identifier: MIT
/** Shared Zod shapes for Hex CLI replies and stored records. @module */
import { z } from "npm:zod@4.6.7";

/** Any JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** Parsed JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;
/** Any JSON value crossing a wire or test boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

/** Settings of one Hex behavior instance. */
export interface HexGlobalArgs {
  binary: string;
  meetingsDir?: string;
  timeoutMs: number;
}

const TimestampMs = z.number().int().nonnegative();

/** One recorded meeting as `hex meetings list` reports it. */
export const MeetingSummary = z.object({
  application: z.string().nullable(),
  duration_ms: z.number().int().nonnegative(),
  id: z.string().min(1),
  in_progress: z.boolean(),
  status: z.string(),
  timestamp_ms: TimestampMs,
  title: z.string(),
  transcript_source: z.string(),
  warnings: z.array(z.string()),
});
/** Parsed meeting summary. */
export type MeetingSummary = z.output<typeof MeetingSummary>;

/** Reply of `hex meetings list --json`. */
export const MeetingsResponse = z.object({
  version: z.number().int(),
  meetings: z.array(MeetingSummary),
  skipped: z.array(z.unknown()),
  truncated: z.boolean(),
});
/** Stored `meetings` record. */
export const MeetingsRecord = MeetingsResponse.extend({
  updatedAt: z.iso.datetime(),
});

/** Stored `live` record; null fields mean no meeting is in progress. */
export const LiveRecord = z.object({
  id: z.string().nullable(),
  title: z.string().nullable(),
  startedAtMs: TimestampMs.nullable(),
  updatedAt: z.iso.datetime(),
});

/** One transcript entry from `hex meetings show --json`. */
export const TranscriptEntry = z.object({
  source: z.string(),
  start_ms: TimestampMs,
  end_ms: TimestampMs,
  text: z.string(),
});

/** One chapter from `hex meetings show --json`. */
export const Chapter = z.object({
  number: z.number().int().positive(),
  start_ms: TimestampMs,
  end_ms: TimestampMs,
  title: z.string(),
  summary: z.string(),
});

/** Stored notes from `hex meetings show --json`. */
export const MeetingNotes = z.object({
  generated_at_ms: TimestampMs,
  summary: z.string(),
  title: z.string(),
});

/** Reply of `hex meetings show --json`. */
export const ShowResponse = z.object({
  version: z.number().int(),
  meeting: MeetingSummary,
  entries: z.array(TranscriptEntry),
  chapters: z.array(Chapter).default([]),
  notes: MeetingNotes.nullable().default(null),
});
/** Parsed show reply. */
export type ShowResponse = z.output<typeof ShowResponse>;

/** Calendar invite data from `manifest.json`. */
export const CalendarInfo = z.object({
  title: z.string().nullable(),
  attendees: z.array(z.string()),
});
/** Parsed calendar invite data. */
export type CalendarInfo = z.output<typeof CalendarInfo>;

/** One audio gap in a manifest track. */
export const TrackGap = z.object({
  start_ms: TimestampMs,
  duration_ms: z.number().int().nonnegative(),
});

/** One audio track as `manifest.json` records it. */
export const ManifestTrack = z.object({
  file: z.string().min(1),
  sample_rate: z.number().int().positive(),
  first_pts_us: z.number().int().nullable(),
  last_pts_us: z.number().int().nullable(),
  first_arrival_us: z.number().int().nullable(),
  samples: z.number().int().nonnegative(),
  dropped_packets: z.number().int().nonnegative(),
  gaps: z.array(TrackGap).optional(),
  warning: z.string().nullable().optional(),
});
/** Parsed manifest audio track. */
export type ManifestTrack = z.output<typeof ManifestTrack>;

/** One audio track as the `show` record stores it, with its full path. */
export const StoredTrack = z.object({
  file: z.string(),
  path: z.string(),
  sample_rate: z.number().int(),
  first_pts_us: z.number().int().nullable(),
  last_pts_us: z.number().int().nullable(),
  first_arrival_us: z.number().int().nullable(),
  samples: z.number().int(),
  dropped_packets: z.number().int(),
  gaps: z.array(TrackGap),
  warning: z.string().nullable(),
});
/** Parsed stored audio track. */
export type StoredTrack = z.output<typeof StoredTrack>;

/** The fields this extension reads from `manifest.json`. */
export const ManifestFile = z.object({
  created_at_ms: TimestampMs,
  ended_at_ms: TimestampMs.nullable(),
  duration_ms: z.number().int().nonnegative(),
  retention_applies: z.boolean(),
  calendar: CalendarInfo.nullable().optional(),
  system: ManifestTrack.nullable().optional(),
  microphone: ManifestTrack.nullable().optional(),
});
/** Parsed manifest file fields. */
export type ManifestFile = z.output<typeof ManifestFile>;

/** Recording metadata stored in a `show` record. */
export const ShowManifest = z.object({
  created_at_ms: TimestampMs,
  ended_at_ms: TimestampMs.nullable(),
  duration_ms: z.number().int().nonnegative(),
  retention_applies: z.boolean(),
  calendar: CalendarInfo.nullable(),
  audio: z.object({
    system: StoredTrack.nullable(),
    microphone: StoredTrack.nullable(),
  }),
});

/** Stored `show-<meetingId>` record. */
export const ShowRecord = z.object({
  meeting: MeetingSummary,
  entries: z.array(TranscriptEntry),
  chapters: z.array(Chapter).default([]),
  notes: MeetingNotes.nullable(),
  recordingDir: z.string(),
  manifest: ShowManifest,
  updatedAt: z.iso.datetime(),
});
/** Parsed stored show record. */
export type ShowRecord = z.output<typeof ShowRecord>;

/** Stored `search` record. */
export const SearchRecord = z.object({
  query: z.string(),
  limit: z.number().int().min(1),
  output: z.string(),
  updatedAt: z.iso.datetime(),
});

/** One setting as `hex settings list` or `get` reports it. */
export const SettingEntry = z.object({
  key: z.string(),
  value: z.unknown(),
  kind: z.string(),
  choices: z.array(z.string()).optional(),
  writable: z.boolean(),
  about: z.string(),
  available: z.boolean(),
});

/** Reply of `hex settings list --json` and `hex settings get <prefix> --json`. */
export const SettingsResponse = z.object({
  version: z.number().int(),
  status: z.string(),
  settings: z.array(SettingEntry),
});
/** Stored `settings` record. */
export const SettingsRecord = SettingsResponse.extend({
  prefix: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});

/** The meeting part of `hex status --json`. */
export const StatusMeeting = z.object({
  state: z.string(),
  id: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  elapsed_seconds: z.number().nullable().optional(),
  started_at_ms: z.number().nullable().optional(),
});

/** Reply of `hex status --json`. */
export const StatusResponse = z.object({
  version: z.number().int(),
  status: z.string(),
  app_version: z.string(),
  pid: z.number().int(),
  memory_footprint_bytes: z.number().int().nonnegative(),
  listener: z.object({
    running: z.boolean(),
    status: z.string(),
  }),
  capture: z.object({
    state: z.string(),
    recording: z.unknown().nullable(),
    pending_jobs: z.number().int().nonnegative(),
  }),
  meeting: StatusMeeting.nullable(),
  model: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    language: z.string().nullable(),
    installed: z.boolean(),
    preparing: z.unknown().nullable(),
    downloaded_bytes: z.number().int().nonnegative(),
    error: z.string().nullable(),
    backend: z.string().nullable(),
    fallback: z.unknown().nullable(),
  }),
  features: z.object({
    meetings: z.boolean(),
    release_microphone_while_idle: z.boolean(),
    history_retention: z.string(),
  }),
  permissions: z.object({
    ready: z.boolean(),
    microphone: z.string(),
    accessibility: z.string(),
    transcription_model: z.boolean(),
  }),
  window: z.object({
    open: z.boolean(),
    pane: z.string().nullable(),
  }),
  update: z.string().nullable(),
  labs: z.array(z.string()),
  capabilities: z.record(z.string(), z.boolean()),
});
/** Stored `status` record. */
export const StatusRecord = StatusResponse.extend({
  updatedAt: z.iso.datetime(),
});

/** Stored `screenshot` record. */
export const ScreenshotRecord = z.object({
  path: z.string().min(1),
  updatedAt: z.iso.datetime(),
});
