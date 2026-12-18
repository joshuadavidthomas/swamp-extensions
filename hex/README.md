# Hex

Swamp behaviors for the [Hex](https://hexapp.com) app's `hex` command. List recorded meetings and the meeting in progress, read one meeting's transcript, chapters, recording folder, and manifest audio and invitee data, search transcripts, read settings and status, and take a screenshot. The behavior is read-only toward Hex: it never changes settings, records, stops recordings, deletes meetings, quits or restarts Hex, or starts it.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/hex
```

The extension needs Swamp 20261026.182207.0 or newer. Older releases load only models, not behaviors.

It runs the Hex app's bundled command. The default `binary` is `/Applications/Hex.app/Contents/MacOS/hex`; set `binary` when Hex is installed elsewhere. `timeoutMs` limits each command and defaults to 5 minutes, because Hex export can take minutes.

## Usage

Create a behavior and read what Hex has stored. No credentials are needed: the commands read Hex's local files and, for `status` and `settings`, the one running Hex:

```sh
swamp behavior create @josh/hex/hex hex \
  --global-arg binary=/Applications/Hex.app/Contents/MacOS/hex
swamp behavior run hex list
swamp behavior run hex show --input meetingId=latest
swamp behavior run hex search --input query=roadmap --input limit=10
swamp behavior run hex settings
swamp behavior run hex settings --input prefix=meetings
swamp behavior run hex status
```

`list` returns up to `limit` meetings, newest first (default 200, Hex's maximum); `truncated` is true when more exist. `since` and `until` take any time `hex meetings list` accepts, such as `2026-12-01` or epoch milliseconds. `show` accepts a meeting id, a unique id prefix, or `latest`. `search` accepts `query` and an optional `limit`, which defaults to 10. `settings` takes an optional `prefix` such as `meetings`. It reads with `hex settings get <prefix> --json`, or lists every setting with `hex settings list --json` when no prefix is given. There is no `set` or `apply` method.

`screenshot` runs `hex screenshot` and records the path it prints. It captures the display under the pointer, so run it only when you intend to take a screenshot.

Hex keeps each meeting's recordings in `~/Library/Application Support/hex/meetings/<id>/`. Set `meetingsDir` if they live elsewhere. The behavior reads `manifest.json` from that folder and records paths only; it never copies audio.

## Records

Inspect the arguments and stored fields of the type:

```sh
swamp behavior type describe @josh/hex/hex --json
```

| Method | Kind | Arguments | Records |
| --- | --- | --- | --- |
| `list` | `list` | `limit` (1–200, default 200), `since`, `until` | `meetings` and `live` |
| `show` | `read` | `meetingId` | `show-<meetingId>` |
| `search` | `list` | `query`, `limit` | `search` |
| `settings` | `read` | `prefix` | `settings` |
| `status` | `read` | none | `status` |
| `screenshot` | `action` | none | `screenshot` |

- `meetings` holds Hex's `version`, `meetings`, `skipped`, and `truncated` fields plus `updatedAt`. Each meeting has `id`, `title`, `status`, `in_progress`, `timestamp_ms`, `duration_ms`, `application`, `transcript_source`, and `warnings`.
- `live` holds `id`, `title`, and `startedAtMs` for the first meeting with `in_progress: true`, or null for all three when none is in progress, plus `updatedAt`. A workflow can guard on `attributes.id == null` or read `data.latest("hex", "live").attributes.id`.
- `show-<meetingId>` uses the meeting's full id from Hex's reply and holds `meeting`, `entries`, `chapters`, `notes`, `recordingDir`, `manifest`, and `updatedAt`. Each entry has `source`, `start_ms`, `end_ms`, and `text`. `manifest` holds `created_at_ms`, `ended_at_ms`, `duration_ms`, `retention_applies`, `calendar` (`title` and `attendees`, or null), and `audio.system` and `audio.microphone`. Each audio stream has `file`, the absolute `path`, `sample_rate`, `first_pts_us`, `last_pts_us`, `first_arrival_us`, `samples`, `dropped_packets`, `gaps` (`start_ms` and `duration_ms`), and `warning`, or null when that stream is absent.
- `search` holds `query`, `limit`, `output`, and `updatedAt`. `hex meetings search` has no `--json` flag in Hex 3.7.0, so `output` is its printed text.
- `settings` holds Hex's `version`, `status`, and `settings` list plus `prefix` (null for `list`) and `updatedAt`. Each setting has `key`, `value`, `kind`, `choices` when the setting has choices, `writable`, `about`, and `available`.
- `status` holds Hex's versioned status reply plus `updatedAt`: `app_version`, `pid`, `memory_footprint_bytes`, `listener`, `capture`, `meeting`, `model`, `features`, `permissions`, `window`, `update`, `labs`, and `capabilities`.
- `screenshot` holds `path` and `updatedAt`.

## Read-only behavior

`@josh/hex/hex` only reads Hex. It wraps `hex meetings list`, `hex meetings show`, `hex meetings search`, `hex settings get`, `hex settings list`, `hex status`, and `hex screenshot`. It never runs `hex settings set` or `apply`, `hex meetings delete`, `record`, or `stop`, or `hex quit`, `restart`, or `start`, and it never writes under `~/Library/Application Support/hex/`.
