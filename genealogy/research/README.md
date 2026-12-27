# `@josh/genealogy/research`

Vendor- and archive-agnostic research automation rig for `@josh/genealogy/core`.

Coordinates research questions, shared rate-limited search/download queues,
per-site runners, dual blind scan readers, search history deduplication,
generic web archive capture, and a central research desk with starter Swamp
workflows.

## Install

```bash
swamp extension pull @josh/genealogy/core
swamp extension pull @josh/genealogy/research
```

Optional companion extensions:

```bash
swamp extension pull @josh/genealogy/readers   # Claude, Codex & Antigravity blind scan readers
swamp extension pull @josh/genealogy/archives  # 11 prebuilt archive site adapters
```

## Included Behaviors

| Type | Purpose |
| --- | --- |
| `@josh/genealogy/desk` | Central status summary (`where_are_we`), settings store, and background errands (`run_errands`) |
| `@josh/genealogy/question` | Research questions, candidates, leads, records-to-get, investigator assignment and wake lifecycle |
| `@josh/genealogy/queue` | Deduplicated search/download job queue with priority and auto-filing metadata |
| `@josh/genealogy/runner` | Per-site sequential job runner with rate-limit holds and exponential backoff |
| `@josh/genealogy/reader` | Two-pass blind scan transcriber with neutral folders, close-up slicing (`closeups.py`), and fallback ordering |
| `@josh/genealogy/search-history` | Cross-site search deduplication and manual search log |
| `@josh/genealogy/web-archive` | Generic archive page capture, manual search logging, and per-host rate-limited downloads |

## Included Workflows

- `@josh/genealogy/errands` — runs `desk.run_errands` (files completed
  downloads, auto-settles identical blind readings, wakes waiting investigators).
- `@josh/genealogy/work-queue` — runs `runner-<site>.work` in parallel across
  `inputs.sites`.
- `@josh/genealogy/read-scans` — runs configured `reader` passes in parallel
  across `inputs.readers`.

## Extension Points

### 1. Open Site Configuration (`desk` `sites`)

Omit `sites` on `desk` to keep all built-in site metadata enabled, or pass a
custom list combining built-in shorthands and third-party Swamp behaviors:

```yaml
sites:
  - familysearch
  - web-archive
  - name: irish-genealogy
    modelType: "@example/irish-genealogy/records"
    methods: [search, download]
    searchable: true
```

`runner` accepts explicit `site` and `modelType` `globalArguments` (or derives
them from `runner-<site>` + the desk's `sites` registry).

### 2. Pluggable Notifier (`desk` `notifier`)

- `kind: "none"` — silent; `desk.where_are_we` lists ready questions in
  `resultsIn`.
- `kind: "behavior"` — calls any Swamp behavior (`modelType`, `name`, `method`,
  `arguments` expanding `{to}`, `{role}`, `{question}`, `{message}`,
  `{repository}`).
- `kind: "command"` — runs any CLI with JSON message on stdin.
- `kind: "t3code"` — shorthand for `kind: "behavior"` targeting
  `@josh/t3code/runner` `send`.

### 3. Pluggable Scan Readers (`reader` `provider`)

- `provider: "behavior"` — calls any Swamp behavior implementing the `read`
  contract (`{ folder, prompt, schema, model, effort, minutes } -> reading`).
- `provider: "command"` — runs any CLI (`{folder}`, `{prompt}`, `{schema}`,
  `{model}`, optional `sealed: true`, exit code `75` = out of usage).
- `provider: "handout"` — prepares neutral task folders for an external
  orchestrator to run.
- `provider: "claude" | "codex" | "antigravity"` — shorthands dispatching to
  `@josh/genealogy/readers`.

### 4. Pluggable Browser Driver

- Default `browse` driver: configurable via `GENEALOGY_BROWSER`,
  `GENEALOGY_BROWSER_BIN`, `GENEALOGY_BROWSER_PORT`, and
  `GENEALOGY_BROWSER_DOWNLOADS`.
- Generic `command` driver: set `GENEALOGY_BROWSER_DRIVER=command` and
  `GENEALOGY_BROWSER_COMMAND` to any script accepting a Playwright page script
  on stdin and printing JSON on stdout.

## Requirements

- `uv` (for running bundled `files/closeups.py` to slice multi-page scans into
  overlapping close-ups when using `@josh/genealogy/reader`).
