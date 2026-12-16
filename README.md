# swamp-extensions

Custom extensions for [Swamp](https://github.com/swamp-club/swamp).

## Extensions

| Extension | Description |
| --- | --- |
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

Run `deno task fmt` to format the source. Transport tests require `openssl` and start local TLS/WebSocket servers. No test task calls the Sprites API or a T3 Code server.

### Sprites API spec changes

`sprites/spec/` holds normalized snapshots of the Sprites v1 OpenAPI and AsyncAPI specs and the list of known API versions. Each Monday the `sprites-drift` workflow compares them with what Fly publishes and opens or updates one issue when they differ. A failed run means that the comparison could not be made.

From `sprites/`, run `deno task spec:report` to print the differences (exit status 10) and `deno task spec:update` to refresh the snapshots. Commit refreshed snapshots together with the client changes they call for.

## License

swamp-extensions is licensed under the MIT license. See the [`LICENSE`](LICENSE) file for more information.
