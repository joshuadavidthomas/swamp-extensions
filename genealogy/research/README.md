# `@josh/genealogy/research`

Vendor- and archive-agnostic research automation rig for `@josh/genealogy`.

Coordinates research questions, shared rate-limited search/download queues,
per-site runners, dual blind scan readers, search history deduplication,
generic web archive capture, and a central research desk with starter Swamp
workflows.

## Install

```bash
swamp extension pull @josh/genealogy/research
```

`@josh/genealogy/research` declares `@josh/genealogy` as a dependency so
pulling it installs the base extension automatically.

Optional companion extensions (pull only what you use):

```bash
# Blind scan reader implementations
swamp extension pull @josh/genealogy/readers/claude
swamp extension pull @josh/genealogy/readers/codex
swamp extension pull @josh/genealogy/readers/antigravity

# Per-site archive adapters (examples)
swamp extension pull @josh/genealogy/archives/familysearch
swamp extension pull @josh/genealogy/archives/fold3
swamp extension pull @josh/genealogy/archives/findagrave
swamp extension pull @josh/genealogy/archives/national-archives
```

## Fresh-Install Setup

1. Create the shared behaviors (`desk`, `queue`, one `runner-<site>` per
   configured site, and the `reader-1` / `reader-2` passes used by
   `@josh/genealogy/read-scans`):

   ```bash
   swamp behavior create @josh/genealogy/desk desk --json
   swamp behavior create @josh/genealogy/queue queue --json
   swamp behavior create @josh/genealogy/runner runner-web-archive --json
   swamp behavior create @josh/genealogy/reader reader-1 --json
   swamp behavior create @josh/genealogy/reader reader-2 --json
   ```

   Configure `reader-1` (`pass: 1`) and `reader-2` (`pass: 2`) with two
   different models/providers (e.g. `provider: "behavior"` targeting
   `@josh/genealogy/readers/codex` and `@josh/genealogy/readers/claude`, or
   `provider: "handout"`).

2. Configure `desk`'s `globalArguments` (`sites`, `notifier`,
   `maxInvestigations`, `repository`) and publish them once so `queue`,
   `runner`, `question`, and `search-history` see your site list:

   ```bash
   swamp behavior run desk save_settings --json
   ```

   When assigning investigators concurrently, prefer
   `swamp behavior run desk assign_investigation --input ...` so admission
   checks (`maxInvestigations` and non-overlapping `about` people) serialize
   under `desk`'s lock.

3. Run or schedule the bundled starter workflows (no schedules are created
   automatically on pull):
   - `@josh/genealogy/errands` — e.g. every minute (`desk.run_errands`)
   - `@josh/genealogy/work-queue` — e.g. every 5 minutes (`inputs.sites`)
   - `@josh/genealogy/read-scans` — e.g. every 10 minutes (`inputs.readers`)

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

### 1. Open Site Configuration & Site Contract (`desk` `sites`)

When `sites` is omitted on `desk`, only `web-archive` is enabled by default so
new repositories are never nagged about regional archives they have not pulled.
Opt in to any `@josh/genealogy/archives/*` shorthand or register a custom
third-party Swamp behavior:

```yaml
sites:
  - familysearch
  - fold3
  - web-archive
  - name: irish-genealogy
    modelType: "@example/irish-genealogy/records"
    methods: [search, download]
    searchable: true
```

`runner` accepts explicit `site` and `modelType` `globalArguments` (or derives
them from `runner-<site>` + the desk's `sites` registry).

**Implementing your own archive site behavior (the Site Contract):**
Accept `by: z.string()` (required or optional) on every method listed in
`methods` (`queue.add` injects `by` into queued job arguments), and write:
- `search` resources matching `SavedSearch`: `{ fields: { text, ... }, url, status: "complete" | "partial" | "blocked" | "failed" | "not_saved", total: number | null, hits: [{ id, title, url, isNew, ... }], by, at }` (plus optional `question`, `site`, `reason`).
- `verdict` resources (via `mark` / `mark_batch`): `{ id, verdict: "ours" | "not_ours" | "unsure", note, by, at }`.
- `hold` / `rest` resources with `until` ISO-8601 timestamps for rate-limit backoff.
- `download` resources (`{ id, url, title, by, at, status: "saved" | "refused", ... }`) + `scan-<slug(id)>` files so `desk.run_errands` can auto-file downloads into `@josh/genealogy/record`.

### 2. Pluggable Notifier (`desk` `notifier`)

- `kind: "none"` — silent; `desk.where_are_we` lists ready questions in
  `resultsIn`.
- `kind: "behavior"` — calls any Swamp behavior (`modelType`, `name`, `method`,
  `arguments` expanding `{to}`, `{role}`, `{question}`, `{message}`,
  `{repository}`).
- `kind: "command"` — runs any CLI with JSON message on stdin.
- `kind: "t3code"` — shorthand for `kind: "behavior"` targeting
  `@josh/t3code/runner` `send`.

> **Secret boundary:** `desk.save_settings` persists evaluated `desk` settings
> (including `notifier`) as a plain Swamp resource so `question` and `reader`
> can read routing config. Never place API tokens or secrets inside
> `desk.notifier.arguments` or `desk.notifier.command` — keep credentials in
> vault-backed `globalArguments` on the target notifier behavior instead.

### 3. Pluggable Scan Readers & Reader Contract (`reader` `provider`)

`@josh/genealogy/reader` is completely vendor-agnostic and supports three
modes:

- `provider: "behavior"` — invokes **any** Swamp behavior implementing the
  reader contract (`@josh/genealogy/readers/claude`,
  `@josh/genealogy/readers/codex`, `@josh/genealogy/readers/antigravity`, or
  your own custom extension).
- `provider: "command"` — runs any CLI (`{folder}`, `{prompt}`, `{schema}`,
  `{model}`, optional `sealed: true`, exit code `75` = out of usage).
- `provider: "handout"` — prepares neutral task folders for an external
  orchestrator to run.

**Implementing your own reader behavior (the Reader Contract):**
Expose a `read` method (or custom `method` name) accepting:

```ts
{
  folder: string;   // Neutral temp dir holding only scan images
  prompt: string;   // Blind reading instructions
  schema: object;   // JSON Schema the output must match
  model: string;    // Model identifier
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  minutes: number;  // Timeout per scan part
}
```

And write a `reading` resource with:

```ts
{
  output: string;       // JSON transcription matching `schema` (or error text)
  outOfUsage: boolean;  // True on rate/quota limit (triggers fallback)
  sealed: boolean;      // True only if all network/outside-folder tools are off
  at: string;           // ISO-8601 timestamp
}
```

Then point any `reader` pass (or `fallbacks` entry) at your type:

```yaml
pass: 1
provider: behavior
modelType: "@you/my-vision-reader"
model: my-vision-model
```

### 4. Pluggable Browser Driver

- Default `browse` driver: configurable via `GENEALOGY_BROWSER`,
  `GENEALOGY_BROWSER_BIN`, `GENEALOGY_BROWSER_PORT`, and
  `GENEALOGY_BROWSER_DOWNLOADS`.
- Generic `command` driver: set `GENEALOGY_BROWSER_DRIVER=command` and
  `GENEALOGY_BROWSER_COMMAND` to any script accepting a Playwright page script
  on stdin and printing JSON on stdout. *(Note: the command driver runs any
  post-script download check after the subprocess exits, so archive downloads
  that require waiting while the browser tab stays open should use the built-in
  browser driver.)*

## Requirements

- `uv` (for running bundled `files/closeups.py` to slice multi-page scans into
  overlapping close-ups when using `@josh/genealogy/reader`).
