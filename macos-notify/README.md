# macOS Notify

Swamp behavior that shows a macOS notification with `osascript`. The title,
message, subtitle, and sound go to the AppleScript as arguments (`argv`), never
into the script's source, so quotes, backslashes, newlines, and non-ASCII text
cannot break out of the script or change what it runs.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/macos-notify
```

The extension needs Swamp 20261026.182207.0 or newer. Older releases load only
models, not behaviors.

It runs macOS's bundled `osascript`. The default `binary` is
`/usr/bin/osascript`; set `binary` when it lives elsewhere. `timeoutMs` limits
the command and defaults to 15 seconds.

## Usage

Create a behavior and send a notification. No credentials are needed:

```sh
swamp behavior create @josh/macos-notify/notifier notifier
swamp behavior run notifier send --input title="Build finished" --input message="All checks passed"
swamp behavior run notifier send --input title="Build finished" --input message="All checks passed" --input subtitle=meeting-123 --input sound=Glass
```

`send` takes `title` and `message` (required, non-empty), plus optional
`subtitle` and `sound`. `sound` is a macOS notification sound name such as
`Glass`, `Ping`, or `Hero`; an unknown sound name is ignored by macOS. Both
global arguments (`binary`, `timeoutMs`) have defaults, so a definition needs
none of them.

## Records

Inspect the arguments and stored fields of the type:

```sh
swamp behavior type describe @josh/macos-notify/notifier --json
```

| Method | Kind     | Arguments                               | Records        |
| ------ | -------- | --------------------------------------- | -------------- |
| `send` | `action` | `title`, `message`, `subtitle`, `sound` | `notification` |

- `notification` holds `title`, `message`, `subtitle` and `sound` (null when
  omitted), `sentAt`, and `updatedAt`. Each `send` writes a new version of the
  same record, so the latest version is the last notification this definition
  showed.

## Safety

`send` runs
`osascript -e "on run argv" -e "display notification (item 2 of argv) with title (item 1 of argv) ..." -e "end run" <title> <message> <subtitle> <sound>`.
The `-e` lines are fixed strings chosen from whether a subtitle and sound were
given; the caller's text is only ever passed as separate `argv` entries. A title
or message containing quotes, backslashes, or newlines is shown verbatim and
cannot alter the script.

The tests inject a fake command runner, so running them never shows a real
notification.
