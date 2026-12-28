# `@josh/genealogy/readers/codex`

Sealed blind scan reader implementation of the `@josh/genealogy/research` reader
contract, powered by OpenAI's `codex` CLI.

Runs `codex exec` with `--sandbox read-only`, `--ephemeral`,
`--ignore-user-config`, `web_search="disabled"`, and 17 external tool features
disabled, recording runs with `sealed: true`.

## Install

```bash
swamp extension pull @josh/genealogy/readers/codex
```

Requires `codex` on `PATH` (or set `GENEALOGY_CODEX_BIN` / `binary`).

## Configure on `@josh/genealogy/reader`

```yaml
pass: 1
provider: behavior
modelType: "@josh/genealogy/readers/codex"
model: gpt-5.4
effort: high
```

## Behavior

- **Type:** `@josh/genealogy/readers/codex`
- **Global arguments:** optional `binary` path override.
- **Method:** `read({ folder, prompt, schema, model, effort, minutes })`
- **Resource:** `reading` (`{ output, outOfUsage, sealed: true, at }`)
