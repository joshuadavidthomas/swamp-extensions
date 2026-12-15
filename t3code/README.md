# T3 Code

Swamp behaviors for [T3 Code](https://github.com/pingdotgg/t3code). Run coding agents in T3 Code threads, get structured reviews, steer durable workflow runs, and publish phone Home Screen widgets.

## Installation

Install the extension in your Swamp repository:

```sh
swamp extension pull @josh/t3code
```

The extension needs a Swamp release that loads behaviors. Older releases only load models.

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

Set `url` and `token` to reach a server on another machine, or to use a feature the `t3` command lacks. Copy the endpoint from **Settings → Sharing & access** in T3 Code. The token is the access token T3 Code issues when an [outside agent](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) signs in; this extension does not perform that sign-in. Managing workflow runs requires full access.

These examples use an existing vault named `t3code-secrets`. The `vault put` command prompts for the token:

```sh
swamp vault put t3code-secrets MCP_TOKEN
swamp behavior create @josh/t3code/runner remote-agents \
  --global-arg url=https://t3.example.com/mcp \
  --global-arg 'token=${{ vault.get("t3code-secrets", "MCP_TOKEN") }}'
swamp behavior run remote-agents capabilities
```

T3 Code sign-ins last 30 days. This extension does not renew them: when one expires, store a new token.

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

## Behaviors

| Type | Methods |
| --- | --- |
| `@josh/t3code/runner` | `run`, `review`, `send`, `capabilities`, `list`, `search` |
| `@josh/t3code/thread` | `start`, `lookup`, `send`, `attach`, `wait`, `read`, `configure`, `interrupt`, `forceStop`, `organize`, `handoff`, `answerPending`, `queue` |
| `@josh/t3code/workflow` | `start`, `list`, `read`, `questions`, `signal`, `withdraw`, `resume`, `cancel`, `hooks`, `storeList`, `storeSet`, `storeDelete`, `triggerHook` |
| `@josh/t3code/widget` | `set`, `list`, `delete` |

Inspect the arguments and stored fields of any type:

```sh
swamp behavior type describe @josh/t3code/runner --json
```

## Operational limits

### Retries

Nothing that starts or changes work is retried after a lost reply. Check T3 Code first. Over MCP, pass the same `clientRequestId` to repeat a `run`, `review`, `start`, or `send` safely. Workflow `start` uses `idempotencyKey` and `signal` uses `signalId`.

### Time and size

`timeoutMs` limits each request or command and defaults to one minute. `waitTimeoutMs` limits a whole wait and defaults to 30 minutes. Ending a wait does not stop the agent. Responses are capped at 16 MiB by `maxResponseBytes`.

Each method call holds the lock on its behavior instance until it finishes. Use separate instances to run agents at the same time.

### The local command

- `t3` always queues messages. If a thread is waiting on a question, `send` answers that question instead.
- `t3` returns structured output only from one blocking command. If `run`, `review`, or `send` with an `outputSchema` times out there, the thread id is not recorded. Find the thread in T3 Code.
- Prompts go through standard input, but workflow inputs, signals, and stored values are command arguments that other users of the machine may see.

### Secrets

Replies, thread messages, and workflow results are stored as returned and may contain sensitive text. Restrict access to the Swamp repository. `hooks` needs a vault in the repository, because each webhook path is itself a secret. `triggerHook` does not store the path.

Use HTTPS for `url` outside a trusted network, because the token is sent with every request. Redirects are refused. To give this client less than its token allows, set `modeLimit`, such as `auto/default`.

### Handoff

`handoff` asks a person to approve moving a thread to another environment. T3 Code moves only the thread that owns the token, so it works only with a token issued to the bound thread. With any other token it fails without asking.
