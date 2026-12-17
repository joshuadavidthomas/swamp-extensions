# Swamp workers in Cloudflare containers

Work in progress. This directory holds the worker image, an example workflow, and a local proof that they work. The extension that deploys and starts the workers is not here yet.

The proof runs on your machine and calls nothing at Cloudflare. It shows that:

- A container with the worker image connects to `swamp serve` and runs placed steps.
- `@swamp/git` and `@swamp/agent-runner` run on it unchanged. One workflow checks out a private repository, lets the real Codex CLI edit it, and stores the patch, including new files, as Swamp data.
- The worker serves one run and then exits by itself.
- The agent cannot read the worker's tokens, the git token, the model key, or serve's environment.

The model is a small scripted server, so the proof needs no API key and spends nothing.

## Run the proof

You need macOS with Docker (OrbStack or Docker Desktop), Deno, git, OpenSSL, and Swamp at the version in the image's `FROM` line, signed in with `swamp auth login`. On Linux, containers cannot reach a serve that listens on loopback, so the proof does not run there as is.

```sh
cd cloudflare-swamp-worker
deno task prove
```

It takes about 20 seconds once the image is built. `deno task prove:all` adds about 7 minutes of checks for worker lifetime, faults, isolation, and time limits, and compares the image with a worker that runs everything as one user. Add `--platform=linux/amd64` to either command to use the architecture that Cloudflare runs.

Each run starts from an empty repository, with its own serve, port, tokens, and containers, and removes them at the end. The image stays in Docker as `cloudflare-swamp-worker:proof`.

## Layout

| Path | Contents |
| --- | --- |
| `image/` | The worker image. |
| `workflows/agent-patch.yaml` | The example workflow: checkout, agent, patch. |
| `proof/prove.ts` | The proof. |
| `proof/model_server.ts` | The scripted model, an OpenAI Responses API server. |
| `proof/git_server.ts` | A private git server over HTTPS. |
| `proof/probe.pl` | What the agent runs to look for secrets. |

## The worker image

The container starts as root. Its entrypoint passes the tokens to the worker through pipes, then drops to the `swamp` user. Configure it with Swamp's own variables:

| Variable | Value |
| --- | --- |
| `SWAMP_ORCHESTRATOR_URL` | Address of serve. |
| `SWAMP_WORKER_TOKEN` | Enrollment token, made with `--max-enrollments 1`. |
| `SWAMP_SERVER_TOKEN` | Server token with a `worker:<id>` principal and no grants. |
| `SWAMP_WORKER_LABELS` | `pool=agents` for the example workflow. |
| `SWAMP_WORKER_MAX_DISPATCHES` | The number of steps the run places on the worker: 3 for the example. One too few fails the run. |
| `SWAMP_WORKER_IDLE_TIMEOUT` | Ends the worker when a run fails early. It must be longer than any wait between two steps. |

Codex runs as a third user, `agent`. agent-runner runs the `codex` in its cache, so the image puts a launcher there that changes user. The agent can edit the checkout but not its `.git` directory, so it cannot commit. It cannot move or replace `.git` either, because the worker runs git there later and git runs commands named in that directory. The launcher stops everything the agent started when Codex ends.

A run keeps its patch because the workflow sets a lifetime on it; `@swamp/git` drops diffs when the run ends. The patch names binary files but does not contain them.

The workflow's `codexVersion` must be the image's `CODEX_VERSION`. Any other version fails instead of downloading a Codex that would run as the worker's user.

Codex's own sandbox cannot start in a container with Docker's default settings, so the workflow turns it off with `sandbox: danger-full-access`. The separate user takes its place.

## Run serve safely

- Use `--auth-mode token`. Without it, an agent that can reach serve can use it as an administrator.
- Set `dispatch-env-allow: []`. By default serve sends its whole environment to the worker with each step.
- Set `--max-run-duration`. Codex waits without limit for a model it cannot connect to, and neither agent-runner nor the idle timeout stops a busy worker.
- Do not place a step with secrets after an agent step on the same worker.
