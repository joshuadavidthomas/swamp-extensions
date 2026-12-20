# Swamp workers in Cloudflare containers

Run Swamp remote workers in
[Cloudflare Containers](https://developers.cloudflare.com/containers/). The
extension ships:

- `app/`, a Cloudflare Worker with a `Pool` Durable Object and one
  `WorkerContainer` Durable Object per worker.
- `image/`, the container image with Swamp, Codex, and Claude Code.
- `@josh/cloudflare-swamp-worker/pool`, a behavior that builds and deploys the
  app, launches workers, stops them, reports status, and deletes the app and
  its images.
- `workflows/agent-patch.yaml`, an example workflow that checks out a
  repository, runs an agent on a worker, and stores the patch as Swamp data.

A launch starts one container per worker. A workflow can then place
`@swamp/git`, `@swamp/agent-runner`, and other worker-capable steps on those
workers. Each worker enrolls with tokens minted by serve, runs one launch, and
exits when it reaches its dispatch limit, idle timeout, or lifetime.

## Installation

```sh
swamp extension pull @josh/cloudflare-swamp-worker
```

The extension needs Swamp 20261026.182207.0 or newer.

## Requirements

- A Cloudflare account on the Workers Paid plan, because Containers require it.
- Docker and Node.js 22.19 or newer on the machine that runs `deploy`.
- A Cloudflare login that `cf` uses, or an API token that can edit Workers
  Scripts and Containers passed as `apiToken`. Only `deploy` and `delete` need
  Cloudflare credentials. Without `accountId`, they use
  `CLOUDFLARE_ACCOUNT_ID` or the login's only account; a login with several
  accounts needs `accountId`. Use a vault reference for `apiToken`.
- A Swamp vault for the app's control token and for each worker's tokens.
  `swamp repo init` creates one.
- A `swamp serve` that Cloudflare can reach at an HTTPS/WSS address, such as
  through a tunnel or Cloudflare Access. Start it with `--auth-mode token` or
  `--auth-mode oauth`, not open access.
- Serve's dispatch environment allow-list set and empty. Put
  `dispatch-env-allow: []` in `.swamp/serve.yaml`:

  ```yaml
  # .swamp/serve.yaml
  dispatch-env-allow: []
  ```

  Or start serve with an empty `SWAMP_DISPATCH_ENV_ALLOW` (or an empty
  `--dispatch-env-allow`). If the list is missing, or names any variable,
  `launch` refuses to start: by default serve would send its whole environment
  with every step, where an agent could read it.
- `launch` must run inside serve: use an unplaced workflow step, or pass
  `--server` to `swamp behavior run`.
- Serve's Swamp version must match the deployed image's Swamp version. `deploy`
  builds the image for serve's version, or for the `swampVersion` you give, so
  run `deploy` again after upgrading serve.

If serve is behind a login, give it the headers it accepts with `serveHeaders`,
such as a Cloudflare Access service token. The worker's first check of
`/health` must not be answered by a login page.

## Deploy

Store the app's control password in a vault. If you do not use `cf`'s own
login, store a Cloudflare API token there too. `swamp vault put` prompts for
the value:

```sh
swamp vault put default POOL_TOKEN
swamp vault put default CLOUDFLARE_API_TOKEN
```

Make up `POOL_TOKEN` with at least 32 printable characters without spaces. The
app refuses every request without it. Then create a `pool` behavior and deploy.
Give `accountId` and `apiToken`, or omit them to use `cf`'s login and its
only account:

```sh
swamp behavior create @josh/cloudflare-swamp-worker/pool pool \
  --global-arg 'token=${{ vault.get("default", "POOL_TOKEN") }}' \
  --global-arg serveUrl=wss://swamp.example.com \
  --global-arg accountId=YOUR_CLOUDFLARE_ACCOUNT_ID \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}'
swamp behavior run pool deploy
```

`deploy` copies the app and image into a temporary directory, installs the
pinned `cf` and Cloudflare Vite plugin with `npm ci`, builds and pushes the
image with your Docker through `cf deploy`, and deploys the Worker and its
container application. It writes `POOL_TOKEN` as a Worker secret with
`--secrets-file` and waits until the new version answers with the expected
versions and worker limit. It records the app's address in the `deployment`
resource; later methods use it unless the global argument `url` is set.

`deploy` does not remove images pushed by earlier deploys. `delete` removes
them.

The app's container is named `<appName>-workercontainer`. `deploy` and `delete`
refuse to touch a Worker with `appName` that is not a pool app.

## Launch and stop

`launch` mints two tokens per worker through Swamp's token behaviors and stores
their secrets in `tokenVault` (default `default`). It sends them to the app,
which starts the containers. `launch` returns once serve reports every worker
connected and idle.

`launch` must run in serve, for example through `--server`:

```sh
swamp behavior run pool launch \
  --input name=nightly \
  --input maxDispatches=3 \
  --server wss://swamp.example.com
```

A launch name can be reused only after the previous launch with that name has
ended. While it is running, launching the same name with the same settings
returns it without starting another container; different settings are refused.
Every worker gets the label `launch=<name>` and any extra `labels`, so a
workflow job can target them with `labels: { launch: <name> }`.

Check what is running, then stop a launch or everything:

```sh
swamp behavior run pool status \
  --server wss://swamp.example.com
swamp behavior run pool stop --input name=nightly \
  --server wss://swamp.example.com
swamp behavior run pool stop --input all=true \
  --server wss://swamp.example.com
```

`status` asks the app what it runs now and records a `status` resource. `stop`
asks the app to end the containers (giving each `graceMs` to exit) and removes
the worker token secrets. Stopping a launch that is already over is fine.

After `kill -9` of serve during `launch`, serve no longer knows the tokens it
minted, but their vault secrets remain. The next `launch` with that name
recovers the launch the app already has, or starts a new attempt, and removes
the old secrets; `stop` with that name also removes them.

After a cancel, Swamp refuses to revoke the worker tokens. `launch` deletes
their vault secrets instead. The tokens are single-use and also expire.

## Run the example workflow

The example workflow uses two vault secrets in the `default` vault:
`GIT_TOKEN` for the repository and `MODEL_API_KEY` for the model provider. Put
them in the vault first:

```sh
swamp vault put default GIT_TOKEN
swamp vault put default MODEL_API_KEY
```

The workflow comes with the extension. Start serve, then run it through serve:

```sh
swamp workflow run @josh/cloudflare-swamp-worker/agent-patch \
  --server wss://swamp.example.com \
  --input repoUrl=https://git.example.com/me/project.git \
  --input 'prompt=Update the README and add a file under docs.' \
  --input model=gpt-6.3-astra
```

| Input | Meaning |
| --- | --- |
| `repoUrl` | Repository to check out. Required. |
| `prompt` | Prompt for the agent. Required. |
| `model` | Model name for the provider. Required. |
| `provider` | `codex` or `claude`. Defaults to `codex`. |
| `modelBaseUrl` | OpenAI Responses API address. Defaults to `https://api.openai.com/v1`. |
| `idleTimeoutMs` | Worker idle timeout. Defaults to `300000`. |

The workflow has three jobs:

1. `launch` runs in serve as an unplaced step and calls `pool launch` with
   `maxDispatches: 3`.
2. `patch` has affinity and `launch: <run id>` labels, so checkout, agent, and
   diff all run on the same worker. It uses `@swamp/git` `ensure_checkout`, then
   `@swamp/agent-runner` `run`, then `@swamp/git` `worktree_diff`. The diff is
   given a 30-day lifetime because `@swamp/git` drops diffs when the run ends.
3. `cleanup` calls `pool stop` whether the earlier jobs succeeded or failed,
   unless the workflow was canceled. After a cancel, the worker's idle timeout
   ends the container.

The image has one Codex version and one Claude version, and the workflow passes
the matching `version` from the launch record to `agent-runner`. Requesting any
other version fails instead of downloading one that would run as the wrong user.

The workflow turns off Codex's own sandbox with `sandbox: danger-full-access`.
That sandbox cannot start in a container with Docker's default settings; the
image's separate user takes its place.

A stored patch names binary files but does not contain their contents.

## Stop and delete

Delete the app, its container application, and all of its images:

```sh
swamp behavior run pool delete
```

`delete` uses the same credentials as `deploy`: `apiToken` when set, otherwise
`cf`'s login, and `accountId` when set or the login's only account. It
refuses if workers are running or if the app does not answer; pass
`force: true` to delete anyway. It removes the
container application and its images with `cf containers`, then the Worker
last with `cf workers delete`. It deletes every image under the app's
container name, including images left by earlier deploys.

## Arguments

Methods refuse arguments they do not take.

### Global arguments

| Argument | Default | Meaning |
| --- | --- | --- |
| `appName` | `swamp-workers` | Name of the Worker in the account. Up to 42 lowercase letters, digits, and dashes, starting and ending with a letter or digit. |
| `url` | Deployed URL | Address of the app. Must be HTTPS without credentials, query, or fragment; plain HTTP works only for localhost, `127.x.x.x`, or `[::1]`. |
| `token` | Required | Password of the app's control API, which `deploy` sets. 32 or more printable characters without spaces. Use a vault reference. |
| `serveUrl` | Required | Address of this `swamp serve` for the workers. Must be WSS without credentials, query, or fragment; plain WS works only for `host.docker.internal`. |
| `serveHeaders` | None | Headers the workers send to serve. Up to 100 characters per header name, printable values up to 4096 characters. Use vault references for secrets. |
| `tokenVault` | `default` | Vault that holds each worker's tokens while it runs. |
| `accountId` | None | Cloudflare account id: 32 lowercase hex characters. Only `deploy` and `delete` need it. Without it, they use `CLOUDFLARE_ACCOUNT_ID`, or the `cf` login's only account; a login with several accounts needs it. |
| `apiToken` | None | Cloudflare API token, 20 or more printable characters without spaces, that can edit Workers Scripts and Containers. Only `deploy` and `delete` need it. Without it, `cf`'s own login is used. |
| `timeoutMs` | `30000` | Limit for each request, in milliseconds. Between 1000 and 600000. |

### Methods

| Method | Arguments |
| --- | --- |
| `deploy` | `maxWorkers`: integer 1 to 50, default `5`; most containers at a time over all launches. `swampVersion`: optional version of the serve that workers connect to, up to 64 letters, digits, dots, and dashes; defaults to the running swamp's version. |
| `launch` | `name`: required launch name, up to 63 lowercase letters, digits, and dashes. `workers`: integer 1 to 10, default `1`. `maxDispatches`: required integer 1 to 1000, the number of steps a worker takes before it ends. `labels`: optional map of label names to values, default `{}`; labels use up to 63 letters, digits, dots, underscores, slashes, and dashes, starting with a letter or digit; `launch` is reserved. `instance`: one of `basic`, `standard-1`, `standard-2`, `standard-3`, `standard-4`; default `standard-1`. `idleTimeoutMs`: integer 10000 to 21600000, default `300000`. `lifetimeMs`: integer 60000 to 21600000, default `3600000`. `waitTimeoutMs`: integer 1000 to 900000, default `180000`, the limit for workers to connect. |
| `stop` | `name`: optional launch to stop. `all`: boolean, default `false`, stops everything the app runs. Give either `name` or `all=true`. `graceMs`: integer 0 to 20000, default `5000`, time for a worker to end before its container is destroyed. |
| `status` | No arguments. |
| `delete` | `force`: boolean, default `false`, deletes even if workers are running or the app does not answer. |

The behavior stores `deployment`, `launch`, and `status` resources. Launch and
status records are kept for 30 days, and deployment records indefinitely.

## Image isolation

The container starts as root. Its entrypoint reads the worker's tokens through
pipes into the `swamp` user's process, removes them from the environment, and
runs the worker as `swamp` with no inheritable or ambient capabilities.

Before enrolling, the entrypoint checks both users. If `swamp` cannot drop
capabilities, if the agent user still has capabilities, or if either user can
read root's files or process environment, the entrypoint exits with code 101.
The app reports that as `not_isolated`. Other startup exit codes distinguish an
unreachable serve, a non-serve address, serve without authentication, a login in
front of serve, refused tokens, label conflicts, protocol mismatch, and other
enrollment failures.

Agents do not run as the worker. `agent-runner` calls a launcher in its cache
that runs the real Codex or Claude CLI as the `agent` user through
`run-as-agent`, with every capability dropped and `no-new-privs` set. The agent
can edit the checkout, but not `.git`: the worker keeps `.git` out of the
agent's reach so the agent cannot commit or plant commands for the worker's
later git steps. When the CLI ends, everything the agent started is killed.

Claude Code reads its model key from a one-use pipe and is denied `/proc` by
managed settings; its hooks and MCP servers are restricted to managed ones.
Codex excludes the model key from its shell commands. Commands the agent starts
run in a separate group (`no-dump`) that hides the agent's `/proc` entries,
except when Codex's own sandbox is on. The agent therefore cannot read the
worker's tokens, the git token, the model key, or serve's environment.

Containers with the `durable_object` scheduling policy give every process
root's capabilities. The image drops them. On a real Cloudflare deployment, a
worker's steps ran as `swamp` with every capability set empty, no `sudo`, and
no access to the startup environment or `/etc/shadow`.

## Status

On real Cloudflare, `deploy`, `status`, and `delete` have run with a `cf`
login. Before the move to `cf`, a Wrangler deployment of the app ran a worker
for a workflow; no worker has run on a `cf` deployment yet. The proofs,
including the example workflow with Codex and Claude Code and a scripted model,
use Docker and a fake Cloudflare API on this machine. No agent has yet run on a
real deployment with a real model.

## Development

Run these from `cloudflare-swamp-worker/`:

| Task | Does |
| --- | --- |
| `deno task check` | Type-checks behaviors, scripts, proofs, and the shared contract script. |
| `deno task lint` | Lints behaviors, scripts, proofs, and app source and tests. |
| `deno task fmt` | Formats the same files. |
| `deno task fmt:check` | Checks formatting without changing files. |
| `deno task verify:contracts` | Checks that Swamp can read the behavior's argument schemas. |
| `deno task test` | Runs the contract check and the behavior and script tests. |
| `deno task test:app` | Installs the app's npm dependencies, type-checks it, and runs its tests. |
| `deno task drift:report` | Compares the Codex, Claude Code, `cf`, Cloudflare Vite plugin, and Workers types versions pinned in the image and app with the latest stable releases on npm. Exits 10 when any is behind. |
| `deno task prove` | Runs the `patch` and `pool` proofs. |
| `deno task prove:all` | Runs every proof. |

The weekly `cloudflare-swamp-worker-drift` workflow runs
`deno task drift:report` and opens or updates an issue when the pins are behind.
To bump them, update the Codex and Claude Code versions, URLs, checksums, and
`ENV` in `image/Dockerfile` and the matching values in
`app/config-values.json`, update the app's npm dependencies with their lock
file, and run `deno task pack` to refresh `app/packages.json`.

The proofs need macOS with Docker (OrbStack or Docker Desktop), Deno, Node,
git, OpenSSL, and Swamp signed in with `swamp auth login`. On Linux the local
containers cannot reach a serve that listens on loopback, so the proofs do not
run there as is.

`deno task prove` builds the image as `cloudflare-swamp-worker:proof` and runs
the first two parts in a throwaway repository with a local serve, a private git
server, and a scripted model server. No API key is needed. `prove:all` runs all
parts. Add `--platform=linux/amd64` to use the architecture Cloudflare runs.

Run one part or several with `--only=<part>[,<part>]`:

```sh
deno task prove --only=patch
deno task prove --only=pool-failures,isolation
```

The parts are `patch`, `pool`, `pool-failures`, `deploy`, `lifetime`, `faults`,
`isolation`, `capabilities`, and `time-limit`. `deploy` exercises `deploy` and
`delete` against a fake Cloudflare API; the others cover the image and pool
behavior.

The app's own tests are in `app/test/` and use Vitest with Cloudflare's test
plugin and `cloudflare.config.ts`.

## Layout

| Path | Contents |
| --- | --- |
| `manifest.yaml` | Extension manifest. |
| `extensions/behaviors/pool.ts` | The `pool` behavior and its library files. |
| `app/` | The Cloudflare Worker, its Durable Objects, and `cloudflare.config.ts`. |
| `image/` | The container image. |
| `workflows/agent-patch.yaml` | The example workflow. |
| `proof/` | End-to-end proofs and fake servers. |

## Serve safety

- Use `--auth-mode token` or `--auth-mode oauth`. Without authentication, an
  agent that reaches serve could act as an administrator.
- Keep `dispatch-env-allow` set and empty.
- Set `--max-run-duration`. Codex waits without limit for a model it cannot
  reach, and neither `agent-runner` nor the idle timeout stops a busy worker.
- Do not place steps with secrets after an agent step on the same worker.
