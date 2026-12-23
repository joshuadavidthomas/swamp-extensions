# Screen Capture

Swamp behavior that captures one app's window in short bursts and keeps a frame
only when the window changed and then settled. A shared slide or document holds
still and is saved once; camera tiles and scrolling keep moving and are not. The
app is a global argument (`Microsoft Teams` by default), and the window is the
one whose title matches the meeting (across Spaces). When the local user is
screen-sharing in Teams (`Sharing Indicator`), it captures the shared screen or
window region instead of the collapsed compact PiP.

No image is sent anywhere or read by a model. Frames are files on disk, and the
records hold only their paths, hashes, and a 64×36 grayscale thumbnail of the
last sample.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/screen-capture
```

The extension needs Swamp 20261026.182207.0 or newer and macOS. It runs macOS's
own `osascript`, `screencapture`, and `sips`.

### Screen Recording permission

macOS grants Screen Recording to the program that starts the capture: your
terminal for a hand run, and the `swamp` process for `swamp serve`. Without the
grant, `screencapture` saves black frames. The pre-flight check
`screen-recording-allowed` reads the grant with `CGPreflightScreenCaptureAccess`,
which never shows the system prompt, and refuses `capture` with the way to fix
it. Grant it in System Settings > Privacy & Security > Screen & System Audio
Recording, then restart that program.

## Usage

```sh
swamp behavior create @josh/screen-capture/screen screen
swamp behavior run screen capture --input meetingId=1766-4421 --input title="Weekly sync"
swamp behavior run screen collect --input meetingId=1766-4421 --input startedAtMs=1766100000000 --input durationMs=3600000
swamp behavior run screen prune --input doneMeetingIds:json='["1766-4421"]'
```

Run `capture` once a minute while a meeting is live (a scheduled workflow does
this); each call is a burst of about `forSeconds` and is short enough that the
next minute's call does not overlap it.

### Global arguments

| Argument | Default | What it does |
| --- | --- | --- |
| `dir` | `~/.local/share/meeting-notes/frames` | Where frames go, as `<dir>/<meetingId>/<time>.jpg`. Keep it outside every repository. |
| `app` | `Microsoft Teams` | The app whose windows are searched. |
| `everySeconds` | `5` | Seconds between samples in a burst. |
| `changedShare` | `0.2` | A sample is a change when more than this share of the thumbnail cells differ from the last kept frame. |
| `settledShare` | `0.05` | A change is kept when the next sample differs from it by at most this share. |
| `minGapSeconds` | `15` | Least time between two kept frames. |
| `maxFrames` | `120` | Most frames kept for one meeting. |
| `format` | `jpeg` | `jpeg` or `png`. |
| `maxWidth` | `1600` | A wider frame is shrunk to this width. |
| `keepAll` | `false` | Keep every sample, with its thumbnail, as raw material for `replay`. For a `screen-raw` definition. |

## The keep rule

Each sample is shrunk with `sips` to a 64×36 grayscale grid and compared with
the last kept frame cell by cell. A cell differs when its brightness moved by
more than 24 of 255, so compression noise does not count. A sample is kept when
all of these hold:

- it differs from the last kept frame in more than `changedShare` of the cells;
- the next sample differs from it in at most `settledShare` of the cells (it
  held still);
- at least `minGapSeconds` have passed since the last kept frame;
- fewer than `maxFrames` frames are kept.

A changed sample is saved at once and held as pending. The next sample, in the
same burst or the next tick's first, decides whether it stays; a rejected one is
deleted. The last kept frame, the last sample, and the pending one are carried in
the tick record, so a burst can end and the next one carries on. A pending
frame older than three minutes is dropped.

## Methods

| Method | Kind | Arguments | Records |
| --- | --- | --- | --- |
| `capture` | `action` | `meetingId`, `title`, `forSeconds` (50) | `tick-<meetingId>-<time>` |
| `collect` | `read` | `meetingId`, `startedAtMs`, `durationMs` | `frames-<meetingId>` |
| `prune` | `action` | `doneMeetingIds`, `maxAgeDays` (30) | `pruned` |
| `replay` | `read` | `meetingId`, `startedAtMs`, `source` | `replay-<meetingId>` |

- `capture` finds the app's on-screen window whose title matches `title`
  (skipping empty titles, the app's main and chat windows, notification banners,
  other window layers, and windows under 400×240). With no match it writes
  `status: "no-window"` and finishes, after carrying the earlier state forward.
  Otherwise it samples every `everySeconds` for `forSeconds`
  (`screencapture -x -o -l <window id>`), keeps frames by the rule above, and
  writes `kept`, `lastThumbnail`, `lastKept`, `pending`, and `totalKeptSoFar`.
- `collect` joins a meeting's tick records into `frames-<meetingId>`: each frame
  with `offsetMs` from `startedAtMs`, its `clock` (`mm:ss`), `path`, and
  `sha256`. Frames more than 5 seconds before the start or after
  `startedAtMs + durationMs`, and frames whose file is gone, are left out. With
  no tick it writes an empty list.
- `prune` deletes the folders of `doneMeetingIds` and any folder whose newest
  file is older than `maxAgeDays`. Only direct subfolders of `dir` are touched,
  and `dir` may not be `/` or the home folder.
- `replay` runs this definition's thresholds over another definition's raw
  samples (`source`, a `keepAll` definition) and writes what it would have kept,
  with offsets. No image is read, so tuning thresholds takes seconds.

## Tests

The tests inject a fake toolkit, command runner, and clock, so running them
never captures a screen or waits. One test runs the real `sips` over a generated
image.
