# T3 Code

Swamp behaviors for [T3 Code](https://github.com/pingdotgg/t3code). Run coding agents in T3 Code threads, get structured reviews, steer durable workflow runs, schedule tasks, manage projects and environment settings, track pull requests, and publish phone Home Screen widgets. Read server usage and health, and drive its preview browser, devices, terminals, and speech recognition. A webhook starts Swamp workflows from T3 Code events, and a report summarizes agent runs, workflows, and server usage.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/t3code
```

The extension needs Swamp 20261026.182207.0 or newer. Older releases load only models, not behaviors.

It supports the latest stable release of T3 Code, and was last tested with 0.1.16. Older releases may lack tools or arguments that it uses. These features need a release newer than 0.1.16, and T3 Code refuses them until then:

- Every method of `widget`
- `refresh` on `runner` `capabilities`
- `sendMode` on `schedule` `create`
- `sidebarRowLayout` on `environment` `setTheme`

It also needs a vault for some methods: see [Secrets](#secrets). `swamp repo init` creates one.

## Connect to T3 Code

### On the same machine

With no `url`, the behaviors run the local `t3` command. It signs in to the running server by itself, so there is nothing to configure:

```sh
swamp behavior create @josh/t3code/runner agents
swamp behavior run agents run \
  --input name=slow-tests \
  --input projectId=/path/to/project \
  --input 'prompt=Find why the tests are slow.'
swamp data query 'behavior("agents") && name == "run-slow-tests"' --select content
```

Swamp looks for `t3` at `t3Bin`, then `T3_BIN`, `~/.local/bin/t3`, and `PATH`. Set `baseDir` if the server uses a data directory other than the default.

### Over MCP

Set `url` and `token` to reach a server on another machine, or to use a feature the `t3` command lacks. Copy the endpoint from **Settings → Sharing & access** in T3 Code. The token is the access token T3 Code issues when an [outside agent](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) signs in; this extension does not perform that sign-in. Managing workflow runs, projects, and environment settings, and running a scheduled task by hand, requires full access.

These examples use an existing vault named `t3code-secrets`. The `vault put` command prompts for the token:

```sh
swamp vault put t3code-secrets MCP_TOKEN
swamp behavior create @josh/t3code/runner remote-agents \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run remote-agents capabilities
```

T3 Code sign-ins last 30 days. This extension does not renew them: when one expires, store a new token.

### With a scoped token

`@josh/t3code/ops` and `@josh/t3code/host` use the API that T3 Code's own apps use. They need the server's address and a token with chosen scopes; an MCP token does not work, and neither does the local `t3` command. Issue the token on the server's machine, then store it. The `vault put` command prompts for it:

```sh
t3 auth session issue --label swamp-ops --ttl 30d --token-only \
  --scope orchestration:read --scope diagnostics:read
swamp vault put t3code-secrets OPS_TOKEN
swamp behavior create @josh/t3code/ops server \
  --global-arg url=https://t3.example.com \
  --global-arg 'token=${{ vault.get("t3code-secrets", "OPS_TOKEN") }}'
swamp behavior run server serverInfo
```

Without `--scope`, the token can do nearly everything. Grant only what your methods need:

| Scope | Methods |
| --- | --- |
| None | `ops`: `serverInfo` |
| `orchestration:read` | `ops`: `hostResources`, `databaseStorage`, `turnDiff`, `threadDiff`. `host`: `previewList`, `deviceList`, `deviceDetail` |
| `diagnostics:read` | `ops`: `usageSummary`, `refreshUsageRates`, `traceDiagnostics` |
| `filesystem:read` | `ops`: `getWorkflowDef` |
| `settings:write` | `ops`: `storageCleanup` |
| `access:write` and `orchestration:read` | `ops`: `createGuestShare` |
| `orchestration:operate` | `ops`: `webhookDeliveries`, `rotateWebhookToken`. `host`: `deviceOpen`, `deviceClose`, `deviceShutdown`, `deviceAction`, `voiceStatus`, `transcribe`, and `deviceList` with `retryHostId` |
| `preview:operate` | `host`: `previewOpen`, `previewClose` |
| `terminal:operate` | `ops`: `saveWorkflowDef`, `deleteWorkflowDef`. `host`: `terminalOpen`, `terminalWrite`, `terminalClose` |

`terminal:operate` lets its holder run any command on the server's machine. Give `ops` and `host` separate tokens. `t3 auth session list` shows issued tokens, and `t3 auth session revoke` ends one.

### What each transport supports

| Feature | `t3` command | MCP |
| --- | --- | --- |
| Start, message, read, list, and wait for threads | Yes | Yes |
| Set a model | Yes | Yes |
| Runtime and interaction modes, send modes, retry keys | No | Yes |
| Interrupt, organize, queue, attach files, answer by question | No | Yes |
| Search and capabilities | No | Yes |
| Workflow runs, questions, and stored values | Yes | Yes |
| Trigger a workflow webhook | With `url` set | Yes |
| Add, rename, and remove projects | Yes | Yes |
| List, read, and clone projects, change other settings, list worktrees | No | Yes |
| List and forget linked environments | Yes | Yes |
| Choose a theme by id | Yes | Yes |
| Read or publish themes, set the mode or sidebar layout | No | Yes |
| Environment details, preferences, and agents' MCP servers | No | Yes |
| Scheduled tasks | No | Yes |
| Pull request links, watches, and guides | No | Yes |
| Widgets | No | Yes |
| Linked environments (`environmentId`) | No | Yes |

A method that the chosen transport cannot run fails and names the unsupported setting. Set `transport` to `mcp` or `cli` to override the automatic choice.

## Run and review

`run` starts a thread, waits for it, and stores the reply. Build longer prompts from a file in your Swamp repository:

```sh
swamp behavior run agents run --input '{
  "name": "api-docs",
  "projectId": "/path/to/project",
  "promptFile": "prompts/document.md",
  "variables": {"module": "billing"},
  "files": ["docs/style.md"],
  "workspaceStrategy": {"type": "worktree", "baseRef": "main"}
}'
```

`variables` fill `{{module}}` placeholders. A placeholder without a value fails the method. Without `variables`, the text is sent as written.

`review` asks for a verdict and findings as data:

```sh
swamp behavior run agents review --input '{
  "name": "billing-review",
  "projectId": "/path/to/project",
  "prompt": "Review the changes on this branch against main.",
  "failOnReject": true
}'
```

The stored `review-billing-review` record has `verdict` (`pass` or `fail`), `summary`, and `findings`. Each finding has a `severity`, `area`, `issue`, and `suggestion`. Set `outputSchema` to ask for different data, which is stored in `output`. `failOnReject` then works only if that data also has the default fields.

The reviewer is told not to change files, but that is an instruction, not a restriction. To enforce it, set `interactionMode` to `plan` or narrow `runtimeMode`.

## When an agent asks a question

By default, a run that needs an answer succeeds with `status: waiting_for_answer`, `waitingForAnswer: true`, and a `link` when T3 Code returns one. Use it to skip later workflow steps. A Swamp `guard` skips its step when the expression is true:

```yaml
steps:
  - name: publish
    guard: ${{ data.latest("agents", "run-slow-tests").attributes.waitingForAnswer }}
```

Set `failOnQuestion: true` to fail instead. A run that fails, is interrupted, or outlasts `waitTimeoutMs` always fails the method, after its thread id is stored.

## Manage one thread

An `@josh/t3code/thread` instance is bound to one thread by `start` or `lookup`:

```sh
swamp behavior create @josh/t3code/thread release-notes \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}' \
  --global-arg threadId=THREAD_ID
swamp behavior run release-notes lookup
swamp behavior run release-notes send --input 'prompt=Shorten the introduction.'
swamp behavior run release-notes answerPending
swamp behavior run release-notes answerPending \
  --input '{"answers": {"QUESTION_ID": "Yes"}}'
swamp behavior run release-notes organize --input action=settle
```

Later methods refuse to run if `threadId` or `environmentId` no longer matches the bound thread. Pass `rebind: true` to `start` or `lookup` to replace it.

`answerPending` without `answers` records the open question and its ids.

## Workflows and widgets

```sh
swamp behavior create @josh/t3code/workflow triage
swamp behavior run triage start \
  --input '{"workflow": "triage", "idempotencyKey": "issue-42", "input": {"issue": 42}}'
swamp behavior run triage questions
swamp behavior run triage signal \
  --input '{"runId": "RUN_ID", "wait": "approve", "value": {"choice": "approve"}}'
```

Methods that change something, such as `start` and `signal`, need a [vault](#secrets) in the repository. So does `hooks`, which stores each webhook's path as a secret in its own record, such as `hook-triage-push`. The `hooks` record lists every `workflow` and `name`, with the `record` that holds its path. `triggerHook` finds the path itself, so you do not need to run `hooks` first.

```sh
swamp behavior create @josh/t3code/widget phone \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run phone set --input '{
  "title": "Nightly build",
  "elements": [
    {"type": "text", "text": "Passed", "style": "metric", "tone": "success"},
    {"type": "gauge", "label": "Coverage", "value": 0.91}
  ]
}'
```

`set` without an `id` creates a new widget each time. Pass the stored `id` to update one. List widgets before replacing one with a checklist or counter, because people change those on their phones. Widget tools require a T3 Code server with `homeWidgets` enabled (otherwise `t3_widget_*` is unavailable).

## Schedule tasks

```sh
swamp behavior create @josh/t3code/schedule nightly \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run nightly create --input '{
  "projectId": "PROJECT_ID",
  "prompt": "Update the dependencies and run the tests.",
  "schedule": {"type": "fixed_time", "timeOfDay": "02:30", "weekdays": [1, 2, 3, 4, 5]}
}'
swamp behavior run nightly create \
  --input '{"scheduledTaskId": "TASK_ID", "enabled": false}'
```

A `schedule` has the type `interval`, `fixed_time`, `once`, or `webhook`. `create` with a `scheduledTaskId` updates that task and changes only the settings you give.

T3 Code returns a webhook's URL once, when the task is created, and only if T3 Connect is on. Anyone with the URL can start the task, so `create` stores it as a secret in a separate `webhook` record. Without a vault, Swamp refuses `create` before any task is made. If the URL cannot be stored afterwards, the task is kept, and the method fails with instructions to copy the URL from T3 Code's settings.

`runNow` takes a `scheduledTaskId`, starts that task, and returns without waiting for it. Follow the stored `threadId` with a `thread` behavior.

## Projects

```sh
swamp behavior create @josh/t3code/project projects
swamp behavior run projects create \
  --input '{"title": "Billing", "workspaceRoot": "/srv/billing"}'
swamp behavior run projects update \
  --input '{"projectId": "PROJECT_ID", "title": "Billing API"}'
```

Over MCP, `clone` fetches a repository first, and `create` without a `workspaceRoot` makes a new repository. `clone` does not register a project: pass its stored `cwd` to `create`. Raise `timeoutMs` for a large repository.

The `t3` command reports only a project's id, title, and, for `create`, its folder. Use MCP `read` to record the rest.

`delete` leaves the folder on disk. A project with threads needs `force: true`, which deletes them.

## Environment settings

```sh
swamp behavior create @josh/t3code/environment workstation \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run workstation read
swamp behavior run workstation updateMcpServer --input '{
  "name": "tracker",
  "server": {
    "url": "https://tracker.example.com/mcp",
    "headers": {"Authorization": "Bearer ${TRACKER_TOKEN}"}
  }
}'
```

`updateMcpServer` replaces the whole server, and `"server": null` removes it. T3 Code saves a text value as plain text in its settings file, so name an environment variable of the T3 Code server, as above, or pass `{"stored": true}` to keep a secret entered in T3 Code.

The stored record says only where each value comes from: `stored`, `missing`, `variable`, or `literal`. It leaves out values, command arguments, and everything in the URL after the host.

`unlink` takes the environment to forget as `linkedEnvironmentId`. To change another environment's settings, set the global argument `environmentId` instead.

## Pull requests

```sh
swamp behavior create @josh/t3code/forge prs \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run prs watchPr --input '{
  "threadId": "THREAD_ID",
  "prUrl": "https://github.com/acme/billing/pull/42",
  "until": "merged"
}'
swamp behavior run prs writePrGuides \
  --input '{"pullRequests": [{"url": "https://github.com/acme/billing/pull/42"}]}'
swamp behavior run prs readPrGuide \
  --input prUrl=https://github.com/acme/billing/pull/42
```

Methods about one pull request take its address as `prUrl`, because `url` is the T3 Code server. Each entry of `pullRequests` in `writePrGuides` uses `url`.

`watchPr` wakes the thread's agent when checks fail or pass, when someone comments or reviews, and when the pull request closes. Guides take minutes to write and must be turned on in T3 Code.

T3 Code offers the rest of its pull request tools, its CI tools, and its issue tools only to agents inside its threads. To open, review, or merge a pull request, read CI logs, or work on issues, ask an agent with `@josh/t3code/runner`, or use an extension for your Git host.

## Server operations

```sh
swamp behavior run server usageSummary \
  --input sinceDay=2026-12-01 --input untilDay=2026-12-15
swamp behavior run server threadDiff \
  --input '{"threadId": "THREAD_ID", "toTurnCount": 3}'
swamp behavior run server saveWorkflowDef \
  --input name=triage.ts --input sourceFile=workflows/triage.ts
```

`usageSummary` can return the last scan while a new one runs, with `refreshing: true` on its sources. Set `awaitRefresh: true` to wait.

`saveWorkflowDef` takes the text as `source` or a repository file as `sourceFile`. It fails if T3 Code does not run the new version, after storing the `problems`.

`turnDiff` and `threadDiff` store the diff as a text file, and a small record with its turns, size in `bytes`, whether it was `truncated`, and the `fileName` to read. A thread with several repositories gets a file for each one, listed under `repositories`. `getWorkflowDef` does the same for each definition's source:

```sh
swamp data query 'behavior("server") && name == "thread-diff-patch-THREAD_ID"' --select content
```

`createGuestShare` stores a link that lets one person without an account watch a thread for 24 hours. It replaces the thread's last link, and needs guest links turned on and T3 Connect running. `rotateWebhookToken` stores a webhook task's new URL; the old one stops working at once. Both store the URL as a secret.

`storageCleanup` deletes files by the cleanup rules set in T3 Code, without asking.

## Previews, devices, terminals, and speech

```sh
t3 auth session issue --label swamp-host --ttl 30d --token-only \
  --scope orchestration:read --scope orchestration:operate \
  --scope preview:operate --scope terminal:operate
swamp vault put t3code-secrets HOST_TOKEN
swamp behavior create @josh/t3code/host workbench \
  --global-arg url=https://t3.example.com \
  --global-arg 'token=${{ vault.get("t3code-secrets", "HOST_TOKEN") }}'
swamp behavior run workbench deviceList
swamp behavior run workbench deviceAction --input '{
  "deviceId": "DEVICE_ID",
  "action": {"type": "setAppearance", "value": "dark"}
}'
swamp behavior run workbench terminalOpen \
  --input '{"threadId": "THREAD_ID", "cwd": "/srv/billing"}'
```

`terminalWrite` types text into a terminal, and `enter: true` runs it. The text is not stored. To record a terminal's output, run `terminalOpen` again with `includeHistory: true`, which stores it as a secret. For a command whose result you need, ask an agent with `@josh/t3code/runner` instead.

`deviceOpen` boots the device unless `boot` is false, which can outlast the default `timeoutMs`. A cloud device bills its account until you close it.

`transcribe` takes a recording as base64 `audio`. It must be 16 kHz, mono, and 16-bit: T3 Code reads raw samples, not compressed audio. Convert other files first:

```sh
ffmpeg -i note.m4a -ar 16000 -ac 1 -c:a pcm_s16le note.wav
```

## Use results in a Swamp workflow

A step fails before anything is sent when it passes an argument the method does not take, or one of the behavior's global arguments, such as `url` or `environmentId`.

T3 Code chooses the ids of new projects, scheduled tasks, widgets, and workflow runs, and each record is named after its id. A later step cannot know that name in advance. Read the id from the step that made it instead:

```yaml
steps:
  - name: add_project
    task:
      type: behavior
      behavior: projects
      methodName: create
      inputs:
        title: Billing
        workspaceRoot: /srv/billing
  - name: schedule_updates
    task:
      type: behavior
      behavior: nightly
      methodName: create
      inputs:
        projectId: ${{ steps.add_project.outputs.id }}
        prompt: Update the dependencies and run the tests.
        schedule: {type: interval, everyMs: 86400000}
    dependsOn:
      - step: add_project
        condition:
          type: succeeded
```

`dependsOn` is required: without it, the second step can start before the first has finished. These are the fields to read:

| Step | Field |
| --- | --- |
| `project` `create` | `steps.<step>.outputs.id` |
| `schedule` `create` | `steps.<step>.outputs.scheduledTaskId` |
| `widget` `set` | `steps.<step>.outputs.id` |
| `workflow` `start` or `triggerHook` | `steps.<step>.outputs.runId` |

Use a step name without hyphens, or write `steps["add-project"]`.

Runs and reviews take their record's name from the `name` you give, so `data.latest("agents", "run-slow-tests")` works for them. Names become lowercase, with a hyphen for each run of other characters. A name that is too long, or has letters that cannot be written in `a`–`z`, ends in eight characters computed from the whole name, so that different names keep separate records. Names that differ only in case, accents, or punctuation share one record.

`updatedAt` is when Swamp stored a record. In workflow `run` and `widget` records, it is when T3 Code last changed the item; project, preview, and terminal records keep that time in `sourceUpdatedAt`. A list that comes in pages has `truncated: true` when there is more to read.

## Start workflows from T3 Code events

The `@josh/t3code-events` webhook lets `swamp serve` start a workflow when a turn ends, an agent or guest needs an answer, a watched pull request changes, or a workflow run changes state. `swamp serve` loads webhooks only from collectives the repository trusts, so trust this one:

```sh
swamp extension trust add josh
```

Then add a route to `.swamp/serve.yaml`:

```yaml
version: 2
webhooks:
  - route: /hooks/t3code
    workflow: handle-t3code-event
    secret: "@env=T3CODE_WEBHOOK_SECRET"
    scheme: "@josh/t3code-events"
    config:
      eventTypes: [thread.run_settled, thread.needs_input]
      environmentId: ENVIRONMENT_ID
```

The secret is `whsec_` followed by the base64 of 24 to 64 random bytes. Make one with `echo "whsec_$(openssl rand -base64 32)"`. A malformed secret is not reported when `swamp serve` starts: every delivery is refused with HTTP 401, as it is when the two sides have different secrets.

All `config` settings are optional:

| Setting | Effect |
| --- | --- |
| `eventTypes` | Start the workflow only for these events. Others are acknowledged and dropped. |
| `environmentId` | Your server's id, which T3 Code leaves out of deliveries. Without it, `link` is null. `ops` `serverInfo` records it. |
| `appUrl` | Web app that links open. Defaults to `https://app.t3.codes`. |

Map the fields you need to inputs in the workflow's YAML:

```yaml
trigger:
  inputs:
    event: "${{ webhook.body.event }}"
    threadId: "${{ webhook.body.threadId }}"
    status: "${{ webhook.body.status }}"
```

The body always has the same fields, and those that do not apply are null: `event`, `eventId`, `subscriptionId`, `timestamp`, `cursor`, `sequence`, `environmentId`, `projectId`, `threadId`, `parentThreadId`, `runId`, `workflowRunId`, `workflow`, `status`, `link`, `actor`, `inputKind`, `requestId`, `guestMessageId`, `step`, `title`, and `summary`. `isSubagentChild` and `watchEnded` are true or false, and `pullRequests` is a list.

### Subscribe

Start `swamp serve` first, because T3 Code checks the address while subscribing. This extension does not subscribe for you. From an MCP client signed in to T3 Code, call `events/subscribe` once for each event type:

```json
{
  "name": "thread.run_settled",
  "arguments": {"projectIds": ["PROJECT_ID"]},
  "delivery": {
    "mode": "webhook",
    "url": "https://swamp.example.com/hooks/t3code",
    "secret": "whsec_..."
  },
  "ttlMs": 3600000
}
```

A subscription lasts at most an hour. Send the same request again before the `refreshBefore` time in the reply. T3 Code keeps subscriptions in memory, so a server restart also ends them. Filter arguments depend on the event family: thread milestones take `projectIds` / `threadIds`, while workflow milestones take `workflows` / `workflowRunIds`.

T3 Code delivers only to public HTTPS addresses. To test locally, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on its server.

Two events report on the subscription itself: `gap` when deliveries were lost, and `terminated` when T3 Code ended it, such as after its sign-in was revoked. If you set `eventTypes`, include them to be told. Expiry sends nothing.

T3 Code retries a failed delivery up to four times with the same `eventId`. A delivery can therefore arrive twice, so use `eventId` to skip repeats if that matters. Deliveries signed more than five minutes ago are rejected.

## Read run summaries

The `@josh/t3code-summary` report runs after every `runner`, `thread`, `workflow`, and `ops` method, including failed ones. It shows links to threads, questions waiting for an answer, review findings, workflow runs, and the figures from `usageSummary` and `hostResources`:

```sh
swamp report get @josh/t3code-summary --model agents --markdown
swamp report get @josh/t3code-summary --model agents --json
```

It leaves out agents' replies, diffs, and stored secrets. To turn it off for one behavior, add this to its definition:

```yaml
reports:
  skip: ["@josh/t3code-summary"]
```

## Behaviors

| Type | Methods |
| --- | --- |
| `@josh/t3code/runner` | `run`, `review`, `send`, `capabilities`, `list`, `search` |
| `@josh/t3code/thread` | `start`, `lookup`, `send`, `attach`, `wait`, `read`, `configure`, `interrupt`, `forceStop`, `organize`, `handoff`, `answerPending`, `queue` |
| `@josh/t3code/workflow` | `start`, `list`, `read`, `questions`, `signal`, `withdraw`, `resume`, `cancel`, `hooks`, `storeList`, `storeSet`, `storeDelete`, `triggerHook` |
| `@josh/t3code/schedule` | `create`, `list`, `delete`, `runNow` |
| `@josh/t3code/project` | `list`, `read`, `create`, `update`, `delete`, `clone`, `listWorktrees` |
| `@josh/t3code/environment` | `read`, `listLinks`, `unlink`, `updatePreferences`, `listMcpServers`, `updateMcpServer`, `readTheme`, `setTheme` |
| `@josh/t3code/forge` | `linkPr`, `linkPrs`, `unlinkPr`, `unlinkPrs`, `listThreadPrs`, `watchPr`, `unwatchPr`, `readPrGuide`, `writePrGuides` |
| `@josh/t3code/ops` | `serverInfo`, `usageSummary`, `refreshUsageRates`, `hostResources`, `databaseStorage`, `traceDiagnostics`, `storageCleanup`, `createGuestShare`, `turnDiff`, `threadDiff`, `getWorkflowDef`, `saveWorkflowDef`, `deleteWorkflowDef`, `webhookDeliveries`, `rotateWebhookToken` |
| `@josh/t3code/host` | `previewList`, `previewOpen`, `previewClose`, `deviceList`, `deviceDetail`, `deviceOpen`, `deviceClose`, `deviceShutdown`, `deviceAction`, `terminalOpen`, `terminalWrite`, `terminalClose`, `voiceStatus`, `transcribe` |
| `@josh/t3code/widget` | `set`, `list`, `delete` |

Inspect the arguments and stored fields of any type:

```sh
swamp behavior type describe @josh/t3code/runner --json
```

## Operational limits

### Retries

Nothing that starts or changes work is retried after a lost reply. Check T3 Code first. Over MCP, pass the same `clientRequestId` to repeat a `run`, `review`, `start`, or `send` safely. Schedule `create` takes it for a new task. Workflow `start` uses `idempotencyKey` and `signal` uses `signalId`.

### Time and size

`timeoutMs` limits each request or command and defaults to one minute. `waitTimeoutMs` limits a whole wait and defaults to 30 minutes. Ending a wait does not stop the agent. Responses are capped at 16 MiB by `maxResponseBytes`.

A method that changes something holds the lock on its behavior instance until it finishes. Use separate instances to run agents at the same time. In a local repository, methods that only read or list do not wait for that lock.

`thread` `start`, `send`, and `wait` hold it for the whole wait, up to 30 minutes by default. Until then, `interrupt`, `forceStop`, and a steering `send` on the same instance cannot run. To keep control of a running thread, do one of these:

- Pass `wait: false` to `start` or `send`, and check on the thread with `lookup`.
- Create a second `thread` instance with the same `threadId`, run `lookup` on it, and interrupt or steer from there.

### How long records are kept

Records of things that last, such as threads, runs, reviews, projects, tasks, widgets, links, and webhooks, do not expire. Lists, search results, messages, diffs, workflow definitions, transcripts, and receipts of actions expire after 7 days. Terminal output, `hostResources`, `databaseStorage`, `traceDiagnostics`, `voiceStatus`, and `capabilities` expire after 1 day.

### The local command

- `t3` always queues messages. If a thread is waiting on a question, `send` answers that question instead.
- `t3` returns structured output only from one blocking command. If `run`, `review`, or `send` with an `outputSchema` times out there, the thread id is not recorded. Find the thread in T3 Code.
- Prompts go through standard input, but workflow inputs, signals, and stored values are command arguments that other users of the machine may see.

### Secrets

Replies, thread messages, and workflow results are stored as returned and may contain sensitive text. Restrict access to the Swamp repository.

The `workflow`, `schedule`, `ops`, and `host` behaviors can store secrets: webhook paths and URLs, guest links, and terminal output. Swamp therefore refuses every method of theirs that changes something, and `hooks` and `deviceList`, when the repository has no vault. It refuses before anything is sent to T3 Code. Their other read and list methods work without one. `triggerHook` does not store the path it uses.

Diffs, traces, workflow definitions, and transcripts are stored as returned. A preview tab's URL is stored without its query and fragment.

Webhook bodies and summaries remove credentials they recognize from messages, such as tokens and URL passwords. They cannot recognize every secret.

Pass a secret argument as a vault reference. Project scripts, task prompts, and theme files are stored as returned, so keep secrets out of them.

Use HTTPS for `url` outside a trusted network, because the token is sent with every request. Redirects are refused. To give this client less than its token allows, set `modeLimit`, such as `auto/default`.

### Handoff

`handoff` asks a person to approve moving a thread to another environment. T3 Code moves only the thread that owns the token, so it works only with a token issued to the bound thread. With any other token it fails without asking.
