# `@josh/genealogy/readers`

Multi-vendor blind scan reader adapters for `@josh/genealogy/research`.

Each behavior implements the standard genealogy reader contract (`read` method
taking `{ folder, prompt, schema, model, effort, minutes }` and writing a
`reading` resource `{ output, outOfUsage, sealed, at }`), allowing two
independent model companies to transcribe historical scans in isolation without
sharing mistakes or peeking outside the scan folder.

## Install

```bash
swamp extension pull @josh/genealogy/readers
```

## Included Behaviors

| Type | Backend | Sealed? | Requirements |
| --- | --- | --- | --- |
| `@josh/genealogy/reader-claude` | Claude via `@swamp/agent-runner` (all tools except `Read` disabled) | Yes (`sealed: true`) | `@swamp/agent-runner` + `agentVersion` |
| `@josh/genealogy/reader-codex` | OpenAI `codex` CLI (`--sandbox read-only`, web search & 17 external tools disabled) | Yes (`sealed: true`) | `codex` on `PATH` (or `GENEALOGY_CODEX_BIN` / `binary`) |
| `@josh/genealogy/reader-antigravity` | Google Antigravity `agy` CLI (`--sandbox`, deny rules, stray-tool trace guard) | Guarded (`sealed: false`) | `agy` on `PATH` (or `GENEALOGY_AGY_BIN` / `binary`) |

## Usage with `@josh/genealogy/reader`

Configure `reader-1` and `reader-2` using either the shorthand providers
(`claude`, `codex`, `antigravity`) or explicit `provider: "behavior"`:

```yaml
# reader-1 (Pass 1)
pass: 1
provider: codex
model: gpt-5.4
effort: high
fallbacks:
  - provider: antigravity
    model: gemini-2.5-pro
    effort: high
```
