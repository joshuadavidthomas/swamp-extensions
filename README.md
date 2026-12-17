# swamp-extensions

Custom extensions for [Swamp](https://github.com/swamp-club/swamp).

## Extensions

| Extension | Description |
| --- | --- |
| [`@josh/cloudflare-agents`](cloudflare-agents/) | Cloudflare Agents SDK: run Pi on Workers AI, and Claude Code and Codex in Cloudflare Containers; deploy and delete the app, send prompts and code work, and get reviews. |
| [`@josh/cloudflare-artifacts`](cloudflare-artifacts/) | Cloudflare Artifacts: repos and tokens, and a local checkout sent to an agent elsewhere, whose work comes back as a patch. |
| [`@josh/sprites`](sprites/) | Fly.io Sprites: command execution, files, services, checkpoints, task holds, and network access. |
| [`@josh/t3code`](t3code/) | T3 Code: agent runs and reviews, threads, workflow runs, schedules, projects, pull requests, server operations, event webhooks, and run summaries. |

See each extension's README for installation, usage, and requirements.

## Development

Each extension has its own Deno tasks and Swamp manifest. Work from the extension directory; for Sprites:

```sh
cd sprites
```

On a fresh checkout, initialize the package's local Swamp repository once:

```sh
swamp repo init --tool none
```

Use Deno on PATH, or run `swamp doctor extensions --json` to find Swamp's bundled Deno and use that path below.

```sh
deno task check
deno task lint
deno task fmt:check
deno task test
deno task test:transport
swamp extension fmt manifest.yaml --check --json
swamp extension quality manifest.yaml --json
```

Run `deno task fmt` to format the source. Transport tests require `openssl` and start local TLS/WebSocket servers. No test task calls the Sprites API, a T3 Code server, or Cloudflare.

### Cloudflare Agents app

`cloudflare-agents/app/` is a Worker with its own npm packages and lock file. From `cloudflare-agents/`, `deno task test:app` installs them, checks the types of the Worker and containers, and runs the app's Vitest suite. It needs Node.js 22.19 or newer.

`deno task acceptance [steps]` tests the app and both behaviors together, with the real model where noted and the real `swamp` command. It kills processes in the middle of runs and checks that each prompt still gets one answer. The Pi steps need a `wrangler` login and a full run costs nine small Workers AI prompts; the container steps use Docker and a scripted model, and the deploy step uses a fake Cloudflare API. It runs the app in `wrangler dev` and deploys nothing. It is not run in CI.

`PROTOCOL_VERSION` is written down in both the app and the behavior. Raise it in both when a change would break older copies of the app, which people deploy themselves.

### Publishing t3code

Merging a new `version` in `t3code/manifest.yaml` publishes the extension. Do not push it by hand.

Arguments that several methods share are written once, in `_lib/fields.ts` or a constant. Swamp's registry only finds arguments written inside the behavior's own file, so CI first runs `deno task publish:prepare`, which writes them out in full. The task edits the behaviors in place, so run it only in a copy of the repository.

### Cloudflare Agents dependency changes

The `cloudflare-agents` app and container lock `agents`, `@cloudflare/computer`, the Pi packages (`@earendil-works/pi-ai`, `pi-durable`, `pi-schema`, `pi-telemetry`, and `chord`), `wrangler`, `@cloudflare/workers-types`, `@anthropic-ai/claude-code`, and `@openai/codex`. Each Tuesday the `cloudflare-agents-drift` workflow compares the pinned versions with the latest stable releases on npm and checks that the latest `agents` package still exports every subpath the app imports. It opens or updates one issue when any package is behind or an export is gone. A failed run means that the comparison could not be made.

From `cloudflare-agents/`, run `deno task drift:report` to print the differences (exit status 10 when there are any). It only reads the lock files and the npm registry. Update the versions and lock files, then run `deno task pack` to refresh `app/packages.json`.

### Cloudflare Artifacts

From `cloudflare-artifacts/`, `deno task test` runs the methods against a fake of Cloudflare's REST API, with real Git behind it.

`deno task acceptance` sends a dirty checkout, lets a separate clone push work on it, and applies the result, all with the real `swamp` command. It uses Cloudflare's own Artifacts simulator in `wrangler dev`, so run `npm ci` in `simulator/` first. It needs `jq` and the network, to pull the extended type, but no Cloudflare login, and it creates nothing at Cloudflare.

### Sprites API spec changes

`sprites/spec/` holds normalized snapshots of the Sprites v1 OpenAPI and AsyncAPI specs and the list of known API versions. Each Monday the `sprites-drift` workflow compares them with what Fly publishes and opens or updates one issue when they differ. A failed run means that the comparison could not be made.

From `sprites/`, run `deno task spec:report` to print the differences (exit status 10) and `deno task spec:update` to refresh the snapshots. Commit refreshed snapshots together with the client changes they call for.

### T3 Code releases

`t3code/spec/` records what one stable T3 Code release accepts and returns where the `t3code` extension uses it: MCP tools, `t3` commands, the server API, and webhook events. Each Monday the `t3code-drift` workflow runs the latest release on npm in a temporary folder, records it the same way, and opens or updates one issue when any of it differs, including fields that the extension does not read. A failed run means that the comparison could not be made.

From `t3code/`, run `deno task spec:report` to print the differences (exit status 10) and `deno task spec:update` to refresh the snapshot; add a version such as `0.1.15` to use that release. Both need `git`, `node`, and `npm`, and take about a minute. They use their own home, data folder, and port, so they leave a T3 Code installation on the same machine alone.

The contract tests run every method against the snapshot, so `deno task test` shows what a refreshed snapshot breaks. Features that the extension offers ahead of the recorded release are listed in `NEWER_THAN_RELEASE` in `contract_test.ts` and in the extension's README, which also names the recorded release as the one tested.

The extension supports only the latest stable release. Add a T3 Code feature once a stable release has it.

## License

swamp-extensions is licensed under the MIT license. See the [`LICENSE`](LICENSE) file for more information.
