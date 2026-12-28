# `@josh/genealogy/readers/claude`

Sealed blind scan reader implementation of the `@josh/genealogy/research` reader
contract, powered by Claude through `@swamp/agent-runner`.

Every tool except `Read` is disabled (`disallowedTools`), session persistence is
off, and runs are recorded with `sealed: true`.

## Install

```bash
swamp extension pull @josh/genealogy/readers/claude
swamp extension pull @swamp/agent-runner
```

## Configure on `@josh/genealogy/reader`

```yaml
pass: 1
provider: behavior
modelType: "@josh/genealogy/readers/claude"
model: claude-sonnet-4-6
effort: high
extraArgs:
  agentVersion: "2.1.0"
```

## Behavior

- **Type:** `@josh/genealogy/readers/claude`
- **Global arguments:** optional `defaultAgentVersion`, `auth` (`"cli"` or
  `"apiKey"`).
- **Method:**
  `read({ folder, prompt, schema, model, effort, agentVersion?, minutes })`
- **Resource:** `reading` (`{ output, outOfUsage, sealed: true, at }`)
