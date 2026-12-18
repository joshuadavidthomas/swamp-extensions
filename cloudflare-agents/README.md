# @josh/cloudflare-agents

[Swamp](https://github.com/swamp-club/swamp) behaviors for a
[Cloudflare Agents SDK](https://developers.cloudflare.com/agents/) app. The
extension ships:

- `app/`, a Cloudflare Worker that runs [Pi](https://pi.dev) in a Durable
  Object on Workers AI. Pi works on the files of a
  [Cloudflare Computer](https://blog.cloudflare.com/cloudflare-computer/)
  workspace, and the app reaches code through a Cloudflare Artifacts binding.
  Pi's `exec` tool steps through Computer's backends, using the cheapest one
  that can do the job and starting a container only when one is needed.
- `@josh/cloudflare-agents/deployment`, a behavior that deploys the app with
  Cloudflare's `cf` CLI and the Cloudflare Vite plugin, reports its status, and
  deletes it.
- `@josh/cloudflare-agents/runner`, a behavior that sends prompts, code work,
  and reviews to the app and records the results.

A run continues inside the app, so it outlives the Swamp process that started
it, and any later call can collect its result. The app speaks HTTP protocol 3
with the runner.

Code reaches Pi through a throwaway Cloudflare Artifacts repo: Swamp creates a
fresh repo in the app's Artifacts namespace for each task, copies local files
into it as one commit, runs Pi on it, reads the result branch back, and deletes
the repo. `@josh/cloudflare-artifacts` provides the Swamp side of that exchange.

Claude Code and Codex are available on Cloudflare through
`@josh/cloudflare-swamp-worker`, which runs the real `@swamp/agent-runner`.

## Installation

```sh
swamp extension pull @josh/cloudflare-agents
```

The extension needs Swamp 20261026.182207.0 or newer. `swamp repo init` creates
the vault that stores the app's token and the Cloudflare API token.

## Requirements

- A Cloudflare account with Workers AI and Artifacts enabled. Pi uses Workers
  AI; code runs use the app's Artifacts binding.
- Node.js 22.19 or newer (`app/package.json` declares `>=22.19.0`) where
  `deployment` runs and for `deno task test:app`.
- Docker where `deployment` deploys the container image or where `cf dev` and
  `deno task acceptance` need the container backend. `cf deploy` builds the
  Dockerfile and pushes the image to Cloudflare's managed registry on deploy,
  and `cf dev` builds and runs it locally. The app pins `cf` and
  `@cloudflare/vite-plugin` exactly as development dependencies.
- A Cloudflare login that `cf` uses, or an API token that can edit Workers and
  Containers passed as `apiToken`. Use a vault reference for the token.
- A Swamp vault for `AGENT_TOKEN` and the Cloudflare API token.

## Backends and the container image

Pi's `exec` tool uses Cloudflare Computer's backends registered on its
Workspace. Each backend describes itself to Pi, and the app's plain-language
guidance comes first so Pi picks the cheapest one that can do the job. Backends
connect lazily: registering the container starts nothing until Pi sends a
command to `container-shell`.

| Step | Backend | Status |
| --- | --- | --- |
| 0 | files only (`read`, `ls`, `find`, `grep`, and file mutations) | stable |
| 1 | `CodemodeBackend`, with `codemode:git` | stable |
| 2 | `WorkerShellBackend` in a Worker Loader Dynamic Worker, using `just-bash` | experimental |
| 3 | `ContainerBackend` in a Cloudflare Container, scheduled by the Durable Object | experimental |

- **codemode** is for JavaScript and Git work. It evaluates an ECMAScript
  module in an isolated Worker with `node:fs/promises` and `codemode:git`.
- **worker-shell** is for ordinary shell commands: `cat`, `grep`, `sed`, `awk`,
  `jq`, `find`, text transformations, and its built-in `git`. It cannot run
  `npm`, `node`, `python`, or other binaries outside its command set.
- **container-shell** is for real binaries, package installs, tests, and
  builds. It runs in a full Linux container with direct internet access and
  starts much more slowly than the other two.

Read-only runs (reviews and `readOnly` prompts) keep only the read tools
`read`, `ls`, `find`, and `grep`; they have no `exec` tool.

The container image is the caller's choice. By default the app ships
`app/container/Dockerfile`, Cloudflare's minimal recipe with `computerd` from
`ghcr.io/cloudflare/computer-computerd-linux-x64:<version>` (matching the installed
`@cloudflare/computer` version), `fuse3`, and `ca-certificates` on Debian
`trixie-slim`. It has no Node.js, Git, or other tools; extend or replace it for
what a repo needs.

A caller's own image must run `computerd` as its `ENTRYPOINT`, copied from
`ghcr.io/cloudflare/computer-computerd-linux-x64` at the same version as
`@cloudflare/computer`, and provide libfuse 3.17 or newer (`fuse3` on Debian
trixie or later). Choose it with the `containerImage` global argument: the path
to a Dockerfile that exists on disk, which `cf` builds (with the Dockerfile's
directory as its build context), or a prebuilt image reference in Cloudflare's
managed registry (or an account-scoped repository reference such as
`<account-id>/<repository>@sha256:<digest>`). Without it, the shipped
`app/container/Dockerfile` is used.

## Deploy the app

Store the tokens in the vault (`swamp vault put <vault> <NAME>` prompts for the
value), then create a `deployment` behavior and run `deploy`:

```sh
swamp vault put default AGENT_TOKEN
swamp vault put default CLOUDFLARE_API_TOKEN

swamp behavior create @josh/cloudflare-agents/deployment app \
  --global-arg 'agentToken=${{ vault.get("default", "AGENT_TOKEN") }}' \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}'
swamp behavior run app deploy
swamp behavior run app status
```

`AGENT_TOKEN` must have 16 or more printable characters without spaces. The app
refuses every request unless its `AGENT_TOKEN` is set. Use the same token in the
runner.

`deploy` copies the app into a temporary directory, installs its pinned
packages with `npm ci`, and runs the pinned `cf` through `npx`. It writes the
`AGENT_TOKEN` secret to a private JSON file and passes it with
`--secrets-file`, so the secret never appears in an argument or environment
variable. Without `apiToken`, `cf`'s own login is used; without `accountId`,
the login must have one account or `CLOUDFLARE_ACCOUNT_ID` must be set.

`artifactsNamespace` chooses the Artifacts namespace the app's `ARTIFACTS`
binding uses; it defaults to `default`. Give the same namespace to the
Artifacts behavior that creates the repos for code runs.

Model default: `piModel` sets the Workers AI model for prompts that name none.
A run can name its own model, but a session keeps the model it started with.

### What a deploy creates and changes

A deploy creates:

- The Worker on `workers.dev`, as a new version each deploy. The deploy record
  stores its address, version id, protocol, ready state, and provider list. The
  deploy is ready only when `/v3/info` answers with the same version id and the
  configured token. A `foreign` Worker, one this behavior did not make, is left
  alone unless `takeOver` is true.
- A Durable Object-managed Container application named `<workerName>-piagent`
  for the `PiAgent` class. Its image is built from the chosen Dockerfile or
  taken from the chosen prebuilt reference and pushed to Cloudflare's managed
  registry. The app is an experimental feature of Cloudflare Containers.
- Worker secret `AGENT_TOKEN`. Secrets added to the Worker by hand are never
  removed.
- SQLite Durable Object namespace `PiAgent`.
- The `ARTIFACTS` binding in the configured namespace.

No KV namespace, R2 bucket, AI Gateway, or route is created.

### Delete

`delete` requires `deleteConversations: true`. It removes the container
application (`<workerName>-piagent`) and its images first, then the Worker and
everything in it: versions, conversations, unfinished runs, and unpushed
changes. It is safe to repeat. `delete` refuses a Worker this behavior did not
make.

### Deployment global arguments

| Argument | Default | Meaning |
| --- | --- | --- |
| `workerName` | `swamp-agents` | Worker name and first part of its address. Up to 54 lowercase letters, digits, and dashes. |
| `agentToken` | Required | Token every caller must send. 16 or more printable characters without spaces; use a vault reference. |
| `accountId` | None | Cloudflare account id, 32 lowercase hex characters. Needed when the login has several accounts. |
| `apiToken` | None | Cloudflare API token that can edit Workers and Containers. Without it, `cf`'s own login is used. |
| `url` | None | Address of the app if it is not the `workers.dev` address, such as a custom domain. HTTPS without credentials, query, or fragment. |
| `piModel` | App's value | Workers AI model id for Pi when a prompt names none. |
| `artifactsNamespace` | `default` | Artifacts namespace the app's binding uses. 2 to 63 letters, digits, dots, underscores, or dashes; starts with a letter or digit. |
| `containerImage` | Shipped `app/container/Dockerfile` | Path to your own Dockerfile that exists, or a prebuilt image reference in Cloudflare's managed registry. |

### Deployment methods

| Method | Arguments |
| --- | --- |
| `deploy` | `takeOver`: boolean, default `false`, replaces a Worker of this name that this behavior did not make. `readyTimeoutMs`: integer 1 to 3,600,000, default `180000`, how long the new version may take to answer. |
| `status` | No arguments. Reads the Worker and asks the app without changing anything. Saves `deployed`, `missing`, or `foreign`. |
| `delete` | `deleteConversations`: boolean, default `false`; must be `true`. Deletes the app, conversations, unfinished runs, and unpushed changes. |

Deploy writes a `deployment` resource on each call, including an unready record
when a deploy is uploaded but does not become ready.

## Run prompts

Create a `runner` behavior with the app's URL and token:

```sh
swamp behavior create @josh/cloudflare-agents/runner agent \
  --global-arg url=https://swamp-agents.example.workers.dev \
  --global-arg 'token=${{ vault.get("default", "AGENT_TOKEN") }}'

swamp behavior run agent run \
  --input name=haiku --input 'prompt=Write a haiku about queues.'
swamp data query 'behavior("agent") && name == "run-haiku"' --select content
```

To start a prompt and collect it later, use `submit` and `wait`. A behavior runs
one method at a time, so use separate behaviors or `submit`/`wait` to overlap
prompts.

```sh
swamp behavior run agent submit --input name=jobs --input 'prompt=List three kinds of queue.'
swamp behavior run agent wait --input name=jobs
```

### Runner global arguments

| Argument | Default | Meaning |
| --- | --- | --- |
| `url` | Required | App address. HTTPS without credentials, query, or fragment; plain HTTP works only on this machine (`localhost`, `127.x.x.x`, `[::1]`). |
| `token` | Required | The app's `AGENT_TOKEN`. 16 or more printable characters without spaces; use a vault reference. |
| `defaultModel` | App's value | Workers AI model for prompts that name none. |
| `timeoutMs` | `30000` | Limit for each request, 1,000 to 600,000 ms, not for a whole wait. |

### Runner methods

| Method | Arguments |
| --- | --- |
| `run` | Starts a prompt and waits for its result. Arguments below, plus `waitTimeoutMs`. |
| `submit` | Starts a prompt and returns once the app has stored it. Same arguments as `run` without `waitTimeoutMs`. |
| `wait` | Collects a recorded result: `name`, `session`, `waitTimeoutMs`. Without `name`, the run recorded last. |
| `review` | Reviews a diff or files and records a verdict. Arguments below. |
| `abort` | Stops a run: `name`, `session`, `waitTimeoutMs` (default `600000`). A clone is finished first. |
| `messages` | Reads a session's messages: `name` or `session`. Writes a `transcript-<session>` resource. |
| `deleteSession` | Deletes a finished session: `name` or `session`, and `discardChanges` (default `false`). Writes a `session-<session>` resource. |

Prompt arguments for `run` and `submit`:

| Argument | Default | Meaning |
| --- | --- | --- |
| `name` | Made from the prompt | Run and result name, up to 64 lowercase letters, digits, and dashes. The same name continues an unfinished run; a different prompt, session, code, or options on an unfinished name is refused. |
| `prompt` | Required | Prompt text. |
| `model` | `defaultModel` | Model for this prompt. A session keeps the model it started with. |
| `effort` | None | `low`, `medium`, `high`, `xhigh`, or `max`. Models differ in what they support. With Pi, a session keeps the effort it started with. |
| `session` | New session | Session to continue: the `sessionId` of an earlier result. By default each run has its own session. |
| `codeRepo` | None | Name of the Artifacts repo in the app's namespace to work on. Needs `codeCommit`. |
| `codeCommit` | None | Full 40-character lowercase commit id to start from. A branch in `codeRepo` must have it. |
| `codeBranch` | `agent/<operation id>` | Branch for the result. It must not exist yet or be at `codeCommit`. Nothing is forced. |
| `readOnly` | `false` | The agent can read the code but not change it, and nothing is pushed. Requires `codeRepo`, `codeCommit`, and no `codeBranch`. |
| `waitTimeoutMs` | `1800000` | Limit for the whole wait, up to 2,147,483,647 ms. Applies to `run`, not `submit`. |

`readOnly` defaults to `false` here, unlike `@swamp/agent-runner`, where it
defaults to `true`.

A behavior's methods reject arguments they do not declare. Global arguments
are set on the behavior, not on a method.

### Code work

Give both `codeRepo` and `codeCommit`, or neither. In `readOnly` mode the agent
only reads the checkout and nothing is pushed; for a review on code the app
forces read-only work.

The app gets the repo's Git remote from its Artifacts binding and mints a
short-lived repo token for each clone and push: `read` scope for cloning,
`write` for pushing. The token goes only in the `Authorization` header of that
Git call. It is never stored, sealed, logged, or sent through Swamp.

The app clones the start commit into a Cloudflare Computer workspace, lets Pi
work, commits all changed files as one commit on top of `codeCommit`, and
pushes it to the result branch. A run is finished only after the push. Pi has
file tools and an `exec` tool that uses codemode, worker-shell, or
container-shell as described above; Git cloning, committing, and pushing stay in
the Durable Object. Git's directory is hidden from Pi while it works. Read-only
runs have only read tools and no `exec`. Nothing is pushed when nothing
changed; that is not an error.

Before pushing, the app checks Artifacts' limits: 64 MiB per push, 50,000
objects per push, and 32 MiB per file. A file over the limit fails the commit
step; a push over the limit fails the push step. Both fail with a clear
`too_large` message before anything is sent.

`code` in the result reports `repo`, `startCommit`, `branch`, `changed`,
`commit`, `changedFiles` (at most 1,000), and `changedFileCount`.

For a follow-up on the same work, pass the previous result's `sessionId` as
`session` and its `code.commit` as `codeCommit`, using the same `codeRepo`. A
session is either plain, code, or review, fixed by its first prompt, and works
on one code run at a time. A session whose changes could not be pushed keeps
them until retried or discarded.

Failure of a code step appears in the result as `status: "failed"` with `reason`
`<step>_<cause>` (`step` is `clone`, `run`, `commit`, or `push`; `cause` is
`failed`, `too_large`, or `interrupted`). The app answers an operation with a
`failure` object with `step`, `reason`, and `message`. Transient failures are retried up to 5 times
before the step fails. A failed operation can go on from the failed step with
`wait`; the agent is not asked again.

### Reviews

`review` takes instructions as `prompt` or `promptFile` (exactly one), and what
to review as `diff` or `files` (exactly one). `files` are paths in the code at
`codeCommit` and need `codeRepo` and `codeCommit`; a diff needs no code. A
review on code is read-only. Other arguments are `name`, `model`, `effort`, and
`waitTimeoutMs` (default `1800000`).

The result is stored as `review-<name>` with `reviewResult` fields: `verdict`,
`body`, `findings` (each with `severity` of `critical`, `high`, `medium`, or
`low`, `file`, optional `line`, `description`, optional `example`, optional
`suggestion`), and `highestSeverity` (`critical`, `high`, `medium`, `low`, or
`none`), plus the run fields. Pi gets the format in the prompt and its answer is
read as the review.

The verdict and `highestSeverity` follow the findings whatever the agent wrote:
a `critical` or `high` finding always fails the review. An answer that is not a
valid structured review fails with a critical `N/A` finding. A review that stops
on a usage limit, rate limit, or overloaded API is recorded as failed with
`capacityStop` true, verdict `fail`, no findings, and does not throw. Other
unanswered runs are recorded and then fail the method.

### Abort, messages, and deleting a session

`abort` stops a run and records how it ended (`unanswered` with reason
`aborted` if stopped; a finished run stays as it is). A run whose prompt never
reached the app is recorded as aborted without sending it. Aborting a refused or
lost run fails.

`messages` reads a session's messages, oldest first, into
`transcript-<session>`: fields `sessionId`, `provider`, `messages` (each with
`id`, `role`, `text`, optional `operationId`, `stopReason`, `error`), and
`updatedAt`. Name a run to read its session, or give `session` directly.

`deleteSession` deletes a finished session from the app for good and records
`session-<session>` with `status: "deleted"`. It needs a `name` or `session`,
and refuses while a run in it is unfinished or has an uncollected result unless
`discardChanges` is true. `discardChanges` also deletes changes that could not
be pushed and results that were not collected.

### Results and usage

Each run stores an `operation-<name>` record (prompt, options, state and
status) and a result: `run-<name>` (`runResult`) or `review-<name>`
(`reviewResult`). Operation statuses are `recorded` (not confirmed by the app),
`submitted`, `queued`, `running`, `done`, `unanswered`, `failed` (code could not
be cloned or pushed), `refused` (the app rejected it), and `lost` (the app no
longer knows it).

`runResult` has `output`, `exitCode` (`0` when answered and any code is pushed,
otherwise `1`), `sessionId`, `effort`, `usage`, `capacityStop`, `name`,
`operationId`, `status` (`done`, `unanswered`, or `failed`), `reason`, `error`,
`truncated`, `provider`, `model`, `code`, and `updatedAt`.

`usage` is for one prompt. Fields are `inputTokens`, `outputTokens`,
`cacheReadTokens`, `cacheWriteTokens`, `reasoningOutputTokens`, `costUsd`, and
`numTurns`; `usage` also carries `model`. `costUsd` is an estimate from Pi's
catalog, not a bill, and may be missing. `capacityStop` is true when the run
ended on a rate limit or an overloaded provider. `truncated` is true when the
answer stopped at the model's output limit.

## Example workflow

`@josh/cloudflare-agents/review-and-fix` reviews files in an Artifacts repo at a
commit, fixes the findings when the review's verdict is `fail`, and reports the
result. It uses the `runner` behavior named by `behavior` (default `agent`),
created above, and the same Artifacts namespace as the app's deployment.

```sh
swamp workflow run @josh/cloudflare-agents/review-and-fix \
  --input codeRepo=example-task \
  --input codeCommit=0123456789abcdef0123456789abcdef01234567 \
  --input 'files=["README.md"]' \
  --input 'prompt=Look for bugs in these files.'
```

| Input | Meaning |
| --- | --- |
| `codeRepo` | Artifacts repo in the app's namespace. Required. |
| `codeCommit` | Full 40-character commit id. Required. |
| `files` | JSON array of paths at `codeCommit` to review. Required. |
| `prompt` | Review instructions. The fix step addresses the review's findings. Required. |
| `behavior` | `runner` behavior name. Defaults to `agent`. |

The `review` step runs read-only on the code. The `fix` step is skipped unless
the review verdict is `fail`; it pushes the fix to a new `agent/<operation id>`
branch. The final `report` assert's message names the branch and commit of the
fix, or says nothing changed. Read it from the run's `assertResult.message`, or
follow the `review-findings` and `run-fix` data records.

## What survives

### A killed Swamp process

A method records an operation before sending it, and its id is computed from
data already committed, so a later process computes the same id. If Swamp is
killed by `kill -9` or a power cut, the app keeps running the operation. Use the
same `name` (and the `session` if the prompt was given one) with `wait`:

```sh
swamp behavior run agent wait --input name=haiku
```

`wait` finds an unrecorded run in the app and collects it. If the app does not
have it, the prompt was never sent: repeat `run` with the same name to send it.
Repeating `run` when the app already has it continues that run instead of
asking the model again. `wait` also sends a recorded prompt that never reached
the app and retries a failed code step from where it failed. `submit` then
`wait` in a workflow saves the first step's record before the second starts, so
`wait` knows the name.

If the app accepted an operation and no longer knows it (for example its
storage was deleted), the result is recorded as `lost` and the prompt is not
rerun automatically.

### A stopped Durable Object

The app keeps each session's state in its Durable Object's SQLite storage and
uses the SDK's durability features. A stopped or restarted Durable Object
resumes unfinished work: Pi's loop and code operations continue, and code
operations skip completed clone, commit, and push steps. A step that is stopped
5 times fails with `..._interrupted`; `wait` can retry it from there. A waiting
Swamp process retries unreachable or transient server errors until
`waitTimeoutMs` runs out and then fails, leaving the run in the app for a later
`wait`.

## Security

- **The agent has no credentials.** Pi runs in a Computer workspace rooted at
  `/workspace`; `.git` is moved out of its reach while it works. Read-only runs
  have only the read tools and no `exec` tool. The container backend runs in a
  container with direct internet access but no Cloudflare or Git credentials;
  codemode and worker-shell have no network access.
- **The Git token never reaches the agent or Swamp.** The Durable Object mints
  a short-lived Artifacts repo token from its binding for each clone or push.
  The token is passed only in the `Authorization` header of that Git call and
  is never stored, sealed, logged, or sent through Swamp. The app refuses
  redirects, and the runner redacts the app token from app replies and error
  messages.
- **Caller auth.** Every app request needs `Authorization: Bearer <AGENT_TOKEN>`;
  the app compares digests in constant time.
- **Limits.** Pushes over 64 MiB or 50,000 objects, and files over 32 MiB, fail
  before they are sent.
- **Data.** Prompts and answers are stored as plain text in Swamp data and in
  the app's Durable Objects.

## HTTP contract

Other callers can use the app's HTTP API. Every response is JSON with
`protocol: 3` and `Cache-Control: no-store`; failures carry
`error: { code, message }`. Every request needs `Authorization: Bearer
<AGENT_TOKEN>`. Request bodies are at most 1,048,576 bytes (413
`request_too_large`). WebSocket routes are not supported (400
`websocket_not_supported`).

The only agent path is `pi-agent`:

| Request | Response |
| --- | --- |
| `GET /v3/info` | `app`, `version`, `protocol`, and `providers` with Pi's `defaultModel`. |
| `POST /v3/agents/pi-agent/<session>/operations` | Body `operationId`, `prompt`, optional `model`, `effort`, and `code` (`repo`, `commit`, optional `branch`). 202 with `receipt` (`operationId`, `session`, `accepted: true`) once stored, before the model runs; repeating the same operation returns 200 with `accepted: false`. |
| `POST /v3/agents/pi-agent/<session>/operations/<operationId>/retry` | No body. Returns a `receipt`. For a code operation, a failed one goes on from the failed step, a running one continues, and a finished successful one is unchanged. An operation without code returns 404 `operation_not_found`. |
| `GET /v3/agents/pi-agent/<session>/operations/<operationId>?waitMs=<ms>` | Waits up to `waitMs` (at most 25,000) for the operation to settle, then returns `operation` with its status and outcome. |
| `POST /v3/agents/pi-agent/<session>/operations/<operationId>/abort` | Stops the operation and returns its `operation`. |
| `GET /v3/agents/pi-agent/<session>/transcript` | `messages`: the session's messages, oldest first. |
| `DELETE /v3/agents/pi-agent/<session>[?discardChanges=true]` | Deletes a finished session. Returns `deleted: true`. |

Operations have status `queued`, `running`, `done`, `unanswered`, or `failed`.
A settled operation carries `text`, `model`, `usage`, `error`, `truncated`,
`capacityStop`, `code`, and on failure `failure`. The runner validates every
reply and refuses one that does not match this contract.
