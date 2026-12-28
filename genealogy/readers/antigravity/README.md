# `@josh/genealogy/readers/antigravity`

Guarded blind scan reader implementation of the `@josh/genealogy/research`
reader contract, powered by Google's Antigravity CLI (`agy`).

Runs `agy` with `--sandbox`, `--no-server`, `--disable-slash-commands`,
permission deny rules, and post-run tool-trace inspection that rejects any run
touching tools or paths outside the neutral scan folder (`sealed: false`).

## Install

```bash
swamp extension pull @josh/genealogy/readers/antigravity
```

Requires `agy` on `PATH` (or set `GENEALOGY_AGY_BIN` / `binary`).

## Configure on `@josh/genealogy/reader`

```yaml
pass: 2
provider: behavior
modelType: "@josh/genealogy/readers/antigravity"
model: gemini-2.5-pro
effort: high
```

## Behavior

- **Type:** `@josh/genealogy/readers/antigravity`
- **Global arguments:** optional `binary` path override.
- **Method:** `read({ folder, prompt, schema, model, effort, minutes })`
- **Resource:** `reading` (`{ output, outOfUsage, sealed: false, at }`)
