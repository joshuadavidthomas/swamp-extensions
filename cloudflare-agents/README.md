# @josh/cloudflare-agents

[Swamp](https://github.com/swamp-club/swamp) behaviors for a
[Cloudflare Agents SDK](https://developers.cloudflare.com/agents/) app. The
extension ships:

- `app/`, a Cloudflare Worker that runs three agents in their own Durable
  Objects: Pi on Workers AI (`PiAgent`), and Claude Code (`ClaudeAgent`) and
  Codex (`CodexAgent`) in Cloudflare Containers through the SDK's
  `ContainerHarness`.
- `@josh/cloudflare-agents/deployment`, a behavior that deploys the app with
  Wrangler, reports its status, and deletes it.
- `@josh/cloudflare-agents/runner`, a behavior that sends prompts, code work,
  and reviews to the app and records the results.

A run continues inside the app, so it outlives the Swamp process that started
it, and any later call can collect its result. The app speaks HTTP protocol 3
with the runner.

## Installation

```sh
swamp extension pull @josh/cloudflare-agents
```

The extension needs Swamp 20261026.182207.0 or newer. `swamp repo init` creates
the vault that stores the app's token, the Cloudflare API token, and the model
and Git tokens.

## Requirements

- A Cloudflare account. Pi uses Workers AI. Claude Code and Codex containers
  need the Workers Paid plan.
- Node.js 22.19 or newer (`app/package.json` declares `>=22.19.0`) where
  `deployment` runs and for `deno task test:app`.
- Docker on the machine that runs `deploy` with containers. `deploy` checks
  Docker before contacting Cloudflare. The `WRANGLER_DOCKER_BIN`, `DOCKER_HOST`,
  and `DOCKER_CONTEXT` variables are passed through.
- A Cloudflare login that Wrangler uses, or an API token that can edit Workers
  (and Containers) passed as `apiToken`. Use a vault reference for the token.
- A Swamp vault for `AGENT_TOKEN`, the Cloudflare API token, any model keys or
  AI Gateway token, and the Git token for code work.

## Deploy the app

Store the tokens in the vault (`swamp vault put <vault> <NAME>` prompts for the
value), then create a `deployment` behavior and run `deploy`:

```sh
swamp vault put default AGENT_TOKEN
swamp vault put default CLOUDFLARE_API_TOKEN
swamp vault put default ANTHROPIC_API_KEY
swamp vault put default OPENAI_API_KEY

swamp behavior create @josh/cloudflare-agents/deployment app \
  --global-arg 'agentToken=${{ vault.get("default", "AGENT_TOKEN") }}' \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}' \
  --global-arg containers=claude,codex \
  --global-arg 'anthropicApiKey=${{ vault.get("default", "ANTHROPIC_API_KEY") }}' \
  --global-arg 'openaiApiKey=${{ vault.get("default", "OPENAI_API_KEY") }}'

swamp behavior run app deploy
swamp behavior run app status
```

`AGENT_TOKEN` must have 16 or more printable characters without spaces. The app
refuses every request unless its `AGENT_TOKEN` is set. Use the same token in the
runner.

### Container agents and model access

`containers` defaults to `none`, which deploys only Pi. Use `claude`, `codex`,
or `claude,codex` to add the agents that run in containers. Each container agent
needs a way to reach its model:

- Claude Code needs `anthropicApiKey`, or `anthropicBaseUrl` set to an AI
  Gateway together with `aiGatewayToken`.
- Codex needs `openaiApiKey`, or `openaiBaseUrl` set to an AI Gateway together
  with `aiGatewayToken`.
- `aiGatewayToken` is accepted only with a base URL, and is refused when a
  container agent is on but no base URL is set. With it, the agent needs no key
  of its own.

The key or Gateway token becomes a Worker secret and is added to the container's
outgoing model requests by the egress. Containers never see a key or token.
Codex cannot use Workers AI: its Responses endpoint serves only gpt-oss and only
without streaming, and there is no Anthropic-compatible one. Use OpenAI's own
API or an AI Gateway.

`containerSize` chooses `lite`, `standard-1`, `standard-2`, `standard-3`, or
`standard-4`; the default is `standard-1`. Each session gets its own container
instance, which sleeps after 10 idle minutes. `agentInternet` defaults to
`false`: commands in the containers cannot reach the Internet, and only the
model API route leaves a container. Set it to `true` to let container commands
reach the Internet.

Model defaults: `piModel` sets the Workers AI model for Pi; `claudeModel` and
`codexModel` set the default models for the container agents. Each defaults to
the app's value when omitted. A run can name its own model, but a session keeps
the model it started with.

### What a deploy creates and changes

With both containers on, a deploy creates:

- The Worker on `workers.dev`, as a new version each deploy. The deploy record
  stores its address, version id, protocol, ready state, and provider list. The
  deploy is ready only when `/v3/info` answers with the same version id and the
  configured token. A `foreign` Worker, one this behavior did not make, is left
  alone unless `takeOver` is true.
- Worker secrets `AGENT_TOKEN` plus `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or
  `AI_GATEWAY_TOKEN` as given. The model keys and Gateway token are removed on
  a later deploy when the new settings no longer set them; `AGENT_TOKEN` and
  secrets added to the Worker by hand are never removed. Each removal creates
  one more Worker version, so the record's `versionId` is the version after the
  removals.
- SQLite Durable Object namespaces `PiAgent`, `ClaudeAgent`, and `CodexAgent`.
- Container applications `<worker>-claude` and `<worker>-codex`.
- One image repository in Cloudflare's registry. The account's registry has a
  50 GB cap.

No KV namespace, R2 bucket, AI Gateway, or route is created.

Turning a container agent off on an existing Worker is refused unless
`dropContainers` is true. Its Durable Object class stays bound without a
container, its container application is deleted, unfinished runs fail, and its
conversations remain readable.

### Delete

`delete` requires `deleteConversations: true`. It removes the container
applications, every image tag of the app, and then the Worker. It is safe to
repeat. If the Worker is already gone but this behavior's record names it,
`delete` still removes its orphaned container applications and image tags.
Listing applications in that case needs Containers read/write on the API token;
without `apiToken`, a Wrangler login with several accounts needs `accountId` or
`CLOUDFLARE_ACCOUNT_ID`. `delete` refuses a Worker this behavior did not make.
Old image tags pile up until `delete`.

### Deployment global arguments

| Argument | Default | Meaning |
| --- | --- | --- |
| `workerName` | `swamp-agents` | Worker name and first part of its address. Up to 54 lowercase letters, digits, and dashes. |
| `agentToken` | Required | Token every caller must send. 16 or more printable characters without spaces; use a vault reference. |
| `accountId` | None | Cloudflare account id, 32 lowercase hex characters. Needed when the login has several accounts. |
| `apiToken` | None | Cloudflare API token. Without it, Wrangler's own login is used. |
| `url` | None | Address of the app if it is not the `workers.dev` address, such as a custom domain. HTTPS without credentials, query, or fragment. |
| `piModel` | App's value | Workers AI model id for Pi when a prompt names none. |
| `containers` | `none` | Container agents: `none`, `claude`, `codex`, or `claude,codex`. |
| `containerSize` | `standard-1` | Container size: `lite`, `standard-1` to `standard-4`. |
| `agentInternet` | `false` | Let commands in the containers reach the Internet, not only the model. |
| `anthropicApiKey` | None | Anthropic API key as a Worker secret; use a vault reference. |
| `anthropicBaseUrl` | None | Anthropic API address other than Anthropic's, such as an AI Gateway. |
| `claudeModel` | App's value | Claude Code model when a prompt names none. |
| `openaiApiKey` | None | OpenAI API key as a Worker secret; use a vault reference. |
| `openaiBaseUrl` | None | OpenAI API address other than OpenAI's, such as an AI Gateway. |
| `codexModel` | App's value | Codex model when a prompt names none. |
| `aiGatewayToken` | None | Token of an authenticated AI Gateway at the base URLs; use a vault reference. |

### Deployment methods

| Method | Arguments |
| --- | --- |
| `deploy` | `takeOver`: boolean, default `false`, replaces a Worker of this name that this behavior did not make. `dropContainers`: boolean, default `false`, turns off container agents whose containers run now, deleting their containers, unfinished runs, and unpushed changes. `readyTimeoutMs`: integer 1 to 3,600,000, default `180000`, how long the new version may take to answer. |
| `status` | No arguments. Reads the Worker and asks the app without changing anything. Saves `deployed`, `missing`, or `foreign`. |
| `delete` | `deleteConversations`: boolean, default `false`; must be `true`. Deletes the app, containers, images, conversations, unfinished runs, and unpushed changes. |

Deploy writes a `deployment` resource on each call, including an unready record
when a deploy is uploaded but does not become ready. Container applications and
secrets removed on redeploy are recorded.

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
| `provider` | `pi` | Agent that runs prompts: `pi`, `claude`, or `codex`. `claude` and `codex` need an app deployed with containers. |
| `defaultModel` | App's value | Model for prompts that name none: a Workers AI id for `pi`, or the provider's own id for `claude` and `codex`. |
| `timeoutMs` | `30000` | Limit for each request, 1,000 to 600,000 ms, not for a whole wait. |

### Runner methods

| Method | Arguments |
| --- | --- |
| `run` | Starts a prompt and waits for its result. Arguments below, plus `waitTimeoutMs`. |
| `submit` | Starts a prompt and returns once the app has stored it. Same arguments as `run` without `waitTimeoutMs`. |
| `wait` | Collects a recorded result: `name`, `session`, `codeToken`, `waitTimeoutMs`. Without `name`, the run recorded last. |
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
| `outputSchema` | None | JSON Schema the answer must match; `output` is then JSON text. Only for `claude` and `codex`. Pi refuses it. |
| `session` | New session | Session to continue: the `sessionId` of an earlier result. By default each run has its own session. |
| `codeRemote` | None | Git repository to work on. HTTPS without credentials, query, or fragment; plain HTTP works only on this machine. Needs `codeToken` and `codeCommit`. |
| `codeToken` | None | Token that can read and push to `codeRemote`. 8 or more printable characters without spaces. Swamp does not store it; use a vault reference. |
| `codeCommit` | None | Full 40-character lowercase commit id to start from. A branch on `codeRemote` must have it. |
| `codeBranch` | `agent/<operation id>` | Branch for the result. It must not exist yet or be at `codeCommit`. Nothing is forced. |
| `readOnly` | `false` | The agent can read the code but not change it, and nothing is pushed. Requires `codeRemote`, `codeToken`, and `codeCommit`, and no `codeBranch`. |
| `waitTimeoutMs` | `1800000` | Limit for the whole wait, up to 2,147,483,647 ms. Applies to `run`, not `submit`. |

`readOnly` defaults to `false` here, unlike `@swamp/agent-runner`, where it
defaults to `true`.

A behavior's methods reject arguments they do not declare. Global arguments
are set on the behavior, not on a method.

### Code work

Give all three of `codeRemote`, `codeToken`, and `codeCommit`, or none. In
`readOnly` mode the agent only reads the checkout and nothing is pushed; for a
review on code the app forces read-only work.

The app clones the start commit, lets the agent work, commits all changed files
as one commit on top of `codeCommit`, and pushes it to the result branch. A run
is finished only after the push. Pi has file tools and no shell, so it cannot
run commands, tests, builds, or Git. Claude Code and Codex run in a container
with their CLIs, a shell, and a checkout at `/workspace`; the Durable Object
stages their changed files, writes the one commit itself, and pushes it. In both
cases `code` in the result reports `remote`, `startCommit`, `branch`, `changed`,
`commit`, `changedFiles` (at most 1,000), and `changedFileCount`. If nothing
changed, nothing is pushed; that is not an error.

For a follow-up on the same work, pass the previous result's `sessionId` as
`session` and its `code.commit` as `codeCommit`. A session is either plain,
code, or review, fixed by its first prompt, and works on one code run at a time.
A session whose changes could not be pushed keeps them until retried or
discarded.

The `codeToken` is never stored in Swamp. The app stores it encrypted while the
run needs it and deletes it when the run ends. Give it again when a prompt that
was never sent is resumed with `wait`, or when a failed code step is retried.
`wait` accepts `codeToken` for that.

Failure of a code step appears in the result as `status: "failed"` with `reason`
`<step>_<cause>` (`step` is `clone`, `run`, `commit`, or `push`; `cause` is
`failed`, `too_large`, `commit_not_found`, `branch_exists`, `token_refused`,
`token_missing`, `workspace_lost`, or `interrupted`). The app answers an
operation with a `failure` object with `step`, `reason`, and `message`.
Transient failures are retried up to 5 times before the step fails. A failed
operation can go on from the failed step with `wait` and `codeToken`; a run
whose container was lost with unpushed work cannot be retried.

### Reviews

`review` takes instructions as `prompt` or `promptFile` (exactly one), and what
to review as `diff` or `files` (exactly one). `files` are paths in the code at
`codeCommit` and need `codeRemote`, `codeToken`, and `codeCommit`; a diff needs
no code. A review on code is read-only. Other arguments are `name`, `model`,
`effort`, and `waitTimeoutMs` (default `1800000`).

The result is stored as `review-<name>` with `reviewResult` fields: `verdict`,
`body`, `findings` (each with `severity` of `critical`, `high`, `medium`, or
`low`, `file`, optional `line`, `description`, optional `example`, optional
`suggestion`), and `highestSeverity` (`critical`, `high`, `medium`, `low`, or
`none`), plus the run fields. Claude Code and Codex are held to a JSON Schema
for this shape; Pi is given the same format in the prompt and refuses
`outputSchema`.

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
`updatedAt`. Name a run to read its session, or give `session` directly (then
the behavior's `provider` is used).

`deleteSession` deletes a finished session from the app for good and records
`session-<session>` with `status: "deleted"`. It needs a `name` or `session`,
and refuses while a run in it is unfinished or has an uncollected result unless
`discardChanges` is true. `discardChanges` also deletes changes that could not
be pushed and results that were not collected. Container snapshots are not
removed by `deleteSession`.

### Results and usage

Each run stores an `operation-<name>` record (prompt, options, state and
status) and a result: `run-<name>` (`runResult`) or `review-<name>`
(`reviewResult`). Operation statuses are `recorded` (not confirmed by the app),
`submitted`, `queued`, `running`, `done`, `unanswered`, `failed` (code could not
be cloned or pushed), `refused` (the app rejected it), and `lost` (the app no
longer knows it).

`runResult` has `output` (empty when unanswered; JSON text when `outputSchema`
was given), `exitCode` (`0` when answered and any code is pushed, otherwise
`1`), `sessionId`, `effort`, `usage`, `capacityStop`, `name`, `operationId`,
`status` (`done`, `unanswered`, or `failed`), `reason`, `error`, `truncated`,
`provider`, `model`, `code`, and `updatedAt`.

`usage` is per prompt: both CLIs report per session, and the app computes the
difference from the previous prompt. Fields are `inputTokens`, `outputTokens`,
`cacheReadTokens`, `cacheWriteTokens`, `reasoningOutputTokens`, `costUsd`, and
`numTurns`; `usage` also carries `model`. `costUsd` is an estimate from list
prices, not a bill, and only some agents and models report one. `capacityStop`
is true when the run ended on a rate limit or an overloaded provider.
`truncated` is true when the answer stopped at the model's output limit.

## Example workflow

`@josh/cloudflare-agents/review-and-fix` reviews files at a commit, fixes the
findings when the review's verdict is `fail`, and reports the result. It uses
the `runner` behavior named by `behavior` (default `agent`), created above. The
Git token is read from a vault in each step, so it is never a workflow input.

```sh
swamp vault put default GIT_TOKEN
swamp workflow run @josh/cloudflare-agents/review-and-fix \
  --input codeRemote=https://github.com/example/project.git \
  --input codeCommit=0123456789abcdef0123456789abcdef01234567 \
  --input 'files=["README.md"]' \
  --input 'prompt=Look for bugs in these files.'
```

| Input | Meaning |
| --- | --- |
| `codeRemote` | HTTPS Git repository. Required. |
| `codeCommit` | Full 40-character commit id. Required. |
| `files` | JSON array of paths at `codeCommit` to review. Required. |
| `prompt` | Review instructions. The fix step addresses the review's findings. Required. |
| `behavior` | `runner` behavior name. Defaults to `agent`. |
| `vaultName` | Vault holding the Git token. Defaults to `default`. |
| `secretKey` | Vault key of the Git token. Defaults to `GIT_TOKEN`. |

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
asking the model again. A prompt on code needs `codeToken` again if `wait` has
to send or retry it. `submit` then `wait` in a workflow saves the first step's
record before the second starts, so `wait` knows the name.

If the app accepted an operation and no longer knows it (for example its
storage was deleted), the result is recorded as `lost` and the prompt is not
rerun automatically.

### A stopped Durable Object

The app keeps each session's state in its Durable Object's SQLite storage and
uses the SDK's durability features. A stopped or restarted Durable Object
resumes unfinished work: Pi's loop and container operations continue, and code
operations skip completed clone, commit, and push steps. A step that is stopped
5 times fails with `..._interrupted`; `wait` with `codeToken` can retry it from
there. A waiting Swamp process retries unreachable or transient server errors
until `waitTimeoutMs` runs out and then fails, leaving the run in the app for a
later `wait`.

### A lost container

If a container is lost, its run fails. For a run on code whose unpushed changes
were only in the container, the failure is `<step>_workspace_lost`; there is
nothing to retry, so start a new run. A new run or retry starts a new container
when needed. Containers sleep after 10 idle minutes.

## Security

- **No credentials in the containers.** The model key or AI Gateway token is a
  Worker secret. The SDK's container egress adds it outside the container to the
  model requests; the app's `ModelEgress` passes only the model API routes:
  `POST /v1/messages` and `POST /v1/messages/count_tokens` on the Anthropic
  placeholder host, and `POST /responses`, `POST /responses/compact`, and
  `GET /models` on the OpenAI placeholder host. Everything else gets a 403. With
  `agentInternet` false (the default), container commands cannot reach the
  Internet, and browser/search tools are disabled. With `agentInternet` true,
  commands can reach the Internet, but the keys are still not in the container.
- **The Git token never reaches the agent.** The Durable Object does all Git
  talking: it fetches the start commit, places it in the workspace without the
  token, takes the agent's changed files, writes the one commit itself, and
  pushes it. For Pi, the repository's `.git` directory is hidden out of the
  agent's reach while it works. The app sends the token only to `codeRemote`,
  refuses redirects, refuses non-public addresses unless local development
  allows them, and stores it encrypted while a run needs it. Swamp never stores
  it.
- **Caller auth.** Every app request needs `Authorization: Bearer <AGENT_TOKEN>`;
  the app compares digests in constant time. The runner redacts the app token
  and Git token from app replies and error messages.
- **Data.** Prompts and answers are stored as plain text in Swamp data and in
  the app's Durable Objects. Container snapshots are kept by Cloudflare (see
  below).

## HTTP contract

Other callers can use the app's HTTP API. Every response is JSON with
`protocol: 3` and `Cache-Control: no-store`; failures carry
`error: { code, message }`. Every request needs `Authorization: Bearer
<AGENT_TOKEN>`. Request bodies are at most 1,048,576 bytes (413
`request_too_large`). WebSocket routes are not supported (400
`websocket_not_supported`).

Agent paths use `pi-agent`, `claude-agent`, or `codex-agent`:

| Request | Response |
| --- | --- |
| `GET /v3/info` | `app`, `version`, `protocol`, and `providers` with each enabled agent's `defaultModel`. |
| `POST /v3/agents/<agent>/<session>/operations` | Body `operationId`, `prompt`, optional `model`, `effort`, `outputSchema`, and `code` (`remote`, `token`, `commit`, optional `branch`). 202 with `receipt` (`operationId`, `session`, `accepted: true`) once stored, before the model runs; repeating the same operation returns 200 with `accepted: false`. |
| `POST /v3/agents/<agent>/<session>/operations/<operationId>/retry` | Body `token`. Returns a `receipt`. For a code operation, a failed one goes on from the failed step, a running one uses the new token from then on, and a finished successful one is unchanged. An operation without code returns 404 `operation_not_found`. |
| `POST /v3/agents/<agent>/<session>/operations/<operationId>/abort` | Returns `operation`. A stopped operation ends as `unanswered` with reason `aborted`; an already finished one is unchanged. |
| `GET /v3/agents/<agent>/<session>/operations/<operationId>?waitMs=<ms>` | Returns `operation`, waiting up to `waitMs` (0 to 25,000) for it to settle. An unknown operation is 404 `operation_not_found`. |
| `GET /v3/agents/<agent>/<session>/transcript` | Returns `messages`, oldest first; empty until the session has operations. |
| `DELETE /v3/agents/<agent>/<session>?discardChanges=true` | Deletes a finished session and returns `{ deleted: true }`. Without `discardChanges=true`, refuses (409 `session_busy`) while an operation is unfinished or changes could not be pushed. |

An operation has `operationId`, `session`, `status` (`queued`, `running`,
`done`, `unanswered`, or `failed`), and as applicable `text`, `reason`, `model`,
`usage`, `error`, `truncated`, `capacityStop`, `code` (with `phase` while
running and the result once committed), and `failure` (`step`, `reason`,
`message`). Session and operation ids match
`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. A branch name must be Git-safe and at most
200 characters.

A session's kind is fixed by its first prompt: `code` when `code` has a branch,
`review` when it has `code` without a branch, and `plain` without code. Mixing
kinds, changing a session's model (or Pi's effort), or starting another prompt
while a session's code is busy returns 409 (`session_kind_fixed`,
`session_model_fixed`, `session_effort_fixed`, `session_busy`). Other refusals
include 409 `operation_conflict` (same id with another prompt or options), 409
`provider_off` (agent not deployed), 400 `invalid_request`, `invalid_remote`,
`not_supported`, `unknown_model`, `effort_not_supported`, and 401
`unauthorized`. A missing or too-short `AGENT_TOKEN` secret returns 500
`token_not_configured`.

## Known limits

- Codex cannot use Workers AI. Use the provider's own API or an AI Gateway.
- Container snapshots live up to 30 days and have no delete call, so
  `deleteSession` does not remove them.
- Old image tags pile up until `delete` removes every tag.
- The default Pi model accepts only the efforts `high` and `max`; other efforts
  are refused with the list of supported ones. Pi refuses `outputSchema`.
- `readOnly` defaults to `false` (unlike `@swamp/agent-runner`, where it is
  `true`).
- A review's verdict and `highestSeverity` are forced to follow its findings. A
  review that stops on a limit is recorded as failed with `capacityStop`.
- Usage is per prompt, computed by the app as the difference of session totals.
- Pi code runs download at most 10 MiB (the app object has 128 MB of memory)
  and allow at most 200 turns; Pi has no shell and cannot rename files or make
  them executable. Container code fetches and pushes accept remote answers up to
  500 MiB and limit each request to 8 minutes; an agent's changed files may take
  at most 100 MiB as a Git pack. `changedFiles` lists at most 1,000 files while
  `changedFileCount` counts all.
- On real Cloudflare, only the app without containers has been deployed, run,
  and deleted. The container agents have run only in local `wrangler dev` and
  Docker, and their deploy only against a fake Cloudflare API. Unconfirmed until
  a real deploy with containers: whether Cloudflare accepts a Durable Object
  class kept without its container, and whether deleting one image tag removes
  other tags of the same image (the code works either way).

## Development

Run these from `cloudflare-agents/`:

| Task | Does |
| --- | --- |
| `deno task check` | Type-checks behaviors, scripts, and the shared contract script. |
| `deno task lint` | Lints behaviors, scripts, app source, tests, and containers. |
| `deno task fmt` | Formats the same files. |
| `deno task fmt:check` | Checks formatting without changing files. |
| `deno task verify:contracts` | Checks that Swamp can read the behavior's argument schemas. |
| `deno task test` | Runs the contract check and the behavior and script tests. |
| `deno task test:app` | Installs the app's npm dependencies with `npm ci`, type-checks Worker and container code, and runs the app's Vitest tests. Needs Node.js 22.19 or newer. |
| `deno task pack` | Rewrites `app/packages.json`, a copy of the app's npm files, because Swamp leaves files with npm's names out of a published extension. Run it after any change to `app/package.json`, `app/package-lock.json`, `app/container/package.json`, or `app/container/package-lock.json`. |
| `deno task acceptance [steps]` | Runs end-to-end acceptance steps against the real app, real model where noted, and real `swamp` command. |

`deno task acceptance` without arguments runs every step; pass step names to
run only those. The steps are in four groups:

- `auth run kill unsent restart alarm` — Pi on Workers AI.
- `code codekill coderetry` — Pi on Workers AI, with code.
- `agents cage boxcode boxkill boxlost boxretry boxreview boxabort boxlarge` —
  Claude Code and Codex in local Docker containers against a scripted model.
- `deploy` — Wrangler against a fake Cloudflare account.

A full run sends nine small Workers AI prompts: five in the first group (`auth`
sends none) and four in the second (`coderetry` sends two). A prompt on code
takes a few model turns, and `restart`, `alarm`, and `codekill` kill the app
while the model answers, so the model is asked for that turn again. The
container steps use a scripted model on this machine, and `deploy` holds its
one prompt before it reaches the app, so they cost nothing.

Acceptance needs `npm ci` in `app/`, a signed-in `swamp`, Git, a Wrangler login
with Workers AI for the Pi steps, and Docker for the container and deploy steps.
The app runs in `wrangler dev` and code comes from a Git server on this machine;
nothing is deployed to Cloudflare. Acceptance does not run in CI.

`PROTOCOL_VERSION` appears in both the app and the behavior. Raise it in both,
and change the `/v3` path prefix with it, when a change would break older copies
of the app that people deploy themselves. The app needs Swamp's minimum version
above to load behaviors.
