// SPDX-License-Identifier: MIT
/** Reads a meeting's recording manifest and builds its stored `show` record. @module */
import { HexError, HexTransportError } from "./errors.ts";
import {
  type CalendarInfo,
  type HexGlobalArgs,
  type ManifestFile,
  ManifestFile as ManifestFileSchema,
  type ManifestTrack,
  type ShowRecord,
  ShowRecord as ShowRecordSchema,
  type ShowResponse,
  type StoredTrack,
} from "./schemas.ts";

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

/** Join path parts with forward slashes, without touching the root. */
export function joinPath(...parts: string[]): string {
  const cleaned = parts
    .filter((part) => part.length > 0)
    .map((part, index) => {
      const trimmed = part.replace(/\/+$/, "");
      return index === 0 ? trimmed : trimmed.replace(/^\/+/, "");
    });
  const joined = cleaned.join("/");
  return joined.startsWith("/") ? `/${joined.replace(/^\/+/, "")}` : joined;
}

/** Folder where Hex keeps meeting recordings. */
export function meetingsDir(globalArgs: HexGlobalArgs): string {
  const home = Deno.env.get("HOME") ?? "";
  const configured = globalArgs.meetingsDir
    ? expandHome(globalArgs.meetingsDir, home)
    : joinPath(home, "Library", "Application Support", "hex", "meetings");
  return configured;
}

/** Recording folder and parsed manifest of one meeting. */
export interface MeetingManifest {
  dir: string;
  manifest: ManifestFile;
}

/** Read `<meetingsDir>/<meetingId>/manifest.json`. */
export async function readManifest(
  globalArgs: HexGlobalArgs,
  meetingId: string,
): Promise<MeetingManifest> {
  const dir = joinPath(meetingsDir(globalArgs), meetingId);
  const file = joinPath(dir, "manifest.json");
  let text: string;
  try {
    text = await Deno.readTextFile(file);
  } catch (cause) {
    throw new HexError(
      `No manifest.json at ${file}. Set meetingsDir if Hex keeps recordings elsewhere.`,
      { cause },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new HexTransportError(`${file} did not contain JSON.`, { cause });
  }
  const parsed = ManifestFileSchema.safeParse(value);
  if (!parsed.success) {
    throw new HexTransportError(
      `${file} was not a meeting manifest: ${parsed.error.message}`,
    );
  }
  return { dir, manifest: parsed.data };
}

function storeTrack(
  track: ManifestTrack | null | undefined,
  dir: string,
): StoredTrack | null {
  if (!track) return null;
  const path = track.file.startsWith("/")
    ? track.file
    : joinPath(dir, track.file);
  return {
    file: track.file,
    path,
    sample_rate: track.sample_rate,
    first_pts_us: track.first_pts_us,
    last_pts_us: track.last_pts_us,
    first_arrival_us: track.first_arrival_us,
    samples: track.samples,
    dropped_packets: track.dropped_packets,
    gaps: track.gaps ?? [],
    warning: track.warning ?? null,
  };
}

/** Build the `show-<meetingId>` record from show output and its manifest. */
export function buildShowRecord(
  show: ShowResponse,
  dir: string,
  manifest: ManifestFile,
  updatedAt: string,
): ShowRecord {
  const calendar: CalendarInfo | null = manifest.calendar ?? null;
  const record: ShowRecord = {
    meeting: show.meeting,
    entries: show.entries,
    chapters: show.chapters,
    notes: show.notes,
    recordingDir: dir,
    manifest: {
      created_at_ms: manifest.created_at_ms,
      ended_at_ms: manifest.ended_at_ms,
      duration_ms: manifest.duration_ms,
      retention_applies: manifest.retention_applies,
      calendar,
      audio: {
        system: storeTrack(manifest.system, dir),
        microphone: storeTrack(manifest.microphone, dir),
      },
    },
    updatedAt,
  };
  return ShowRecordSchema.parse(record);
}
