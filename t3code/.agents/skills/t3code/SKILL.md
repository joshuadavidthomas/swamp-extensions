---
name: t3code
description: Run T3 Code from Swamp with the @josh/t3code extension. Use when a task or a Swamp workflow should start, review with, message, or wait for a coding agent in a T3 Code thread; when a stored agent run is waiting for an answer; when reading or changing a T3 Code server, such as its projects, scheduled tasks, own workflow runs, pull request links, settings, usage, terminals, devices, or phone widgets; or when T3 Code events should start a Swamp workflow.
---

# T3 Code

These sources hold the details. Read them when a step below needs them:

- **A type's methods:** `swamp behavior type describe @josh/t3code/<type> --compact --json`
- **One method's arguments**, which `--compact` does not explain:

  ```sh
  swamp behavior type describe @josh/t3code/<type> --json |
    jq '.methods[] | select(.name == "<method>").arguments | {required, properties}'
  ```

- **The README**, with setup and an example for every type: `.swamp/pulled-extensions/@josh/t3code/files/README.md` in the Swamp repository. Read only the section you need.

## 1. Pick the behavior

| To | Use |
| --- | --- |
| Give an agent a task, or get a review with a verdict and findings | `runner` |
| Keep working in one thread: follow up, answer, interrupt, attach files | `thread` |
| Have T3 Code start an agent at set times or from a webhook | `schedule` |
| Start a workflow defined in T3 Code, or answer its questions | `workflow` |
| Add, change, or clone projects | `project` |
| Link pull requests to threads, or have an agent watch one | `forge` |
| Change preferences, agents' MCP servers, or the theme | `environment` |
| Read usage, health, or diffs; edit T3 Code workflow definitions | `ops` |
| Use the preview browser, devices, terminals, or speech recognition | `host` |
| Show something on a phone's Home Screen (needs T3 Code newer than 0.1.16) | `widget` |

"Workflow" alone means a Swamp workflow. Use `@josh/t3code/workflow` only for one that T3 Code itself runs. To put an agent in a Swamp workflow, make a step that calls `runner`.

## 2. Connect

Run `swamp behavior list t3code --json` first, and reuse an instance that already connects. Otherwise create one:

| Connection | Works for | Global arguments |
| --- | --- | --- |
| Local `t3` command | Most of `runner`, `thread`, `workflow`, and `project`, on the machine that runs T3 Code | None |
| MCP | Every type except `ops` and `host` | `url` ending in `/mcp`, and `token` |
| Scoped token | Only `ops` and `host` | `url` without `/mcp`, and `token` |

The local command cannot run methods or arguments whose description says `MCP only`, such as those that limit what an agent may do or read its question. They need MCP, even on the same machine. `schedule`, `forge`, and `widget` are `MCP only` throughout.

For either token, read "Connect to T3 Code" in the README. Have the user enter the token with `swamp vault put`, and pass it as a vault reference. The README's vault name is an example: `swamp vault list` shows this repository's.

## 3. Run

Some methods need another one first:

- **`runner`:** `run` and `review` need a `projectId`. The local command also takes the folder of a registered project. Over MCP, get the id from `project` `list`.
- **`thread`:** run `lookup` with the global argument `threadId` set, or `start` without it, before anything else.
- **`project`:** `clone` only fetches a repository. Pass its stored `cwd` to `create` as `workspaceRoot`.
- **`host`:** `deviceList` gives the ids that the other device methods take.
- **`widget`:** run `list` before replacing a widget, to keep what people changed on the phone.

An agent works in the project's own folder and can edit it, **even during a `review`**:

- To stop it changing anything, pass `interactionMode: plan`. This is `MCP only`.
- To keep changes out of the user's checkout, pass `workspaceStrategy` with `type: worktree` and a `baseRef`. Uncommitted changes are not copied, and the result stays on the new checkout's branch, so ask the agent to report it. Do this for agents that work in parallel, and for a review when MCP is not available.

`runner` and `thread` wait up to 30 minutes for the agent, and lock their instance meanwhile. Agents in parallel also need one instance each. For a long task, pass `wait: false`, which `review` does not take, and check later with `thread` `lookup`.

If a wait times out or a reply is lost, the agent is usually still working. Look at its thread before you run the method again (`runner` `list` finds it if no record was stored), because a second `run` starts a second agent.

## 4. Read the result

`swamp behavior run … --json` prints what it stored, under `dataArtifacts[].attributes`. To read one later:

```sh
swamp data query 'behavior("agents") && name == "run-slow-tests"' --select content
```

| Method | Record | Fields to read |
| --- | --- | --- |
| `runner` `run` and `send` | `run-<name>` | `reply`, and `output` for `outputSchema` data |
| `runner` `review` | `review-<name>`, or only `run-<name>` if the reviewer asked a question | `verdict`, `summary`, `findings` |
| `thread` `start`, `send`, `wait`, and `lookup` | `state` | `status`, `reply`, `output` |

A later workflow step reads them with CEL:

```text
${{ data.latest("agents", "run-slow-tests").attributes.reply }}
```

Records of projects, scheduled tasks, widgets, and T3 Code workflow runs are named after an id that T3 Code picks. A workflow step reads that id from the step that made it: see "Use results in a Swamp workflow" in the README.

## 5. Check for a question

**A method succeeds when the agent stops to ask something.** Check `waitingForAnswer` before you report the work as done.

In a Swamp workflow, pass `failOnQuestion: true` to `run` and `review`, so that later steps do not continue without an answer or read an older record. Pass `failOnReject: true` to `review` to stop the workflow when the verdict is not `pass`. To continue either way, use a `guard` on the next step, which skips the step when its expression is **true**.

When it is true, create a `thread` instance with the record's `threadId` and the same connection arguments as the instance that stored the record. Run `lookup`, then:

- **Over MCP:** run `answerPending`. It stores the questions and their ids in `action-answerPending`. Show them to the user, and run it again with `answers`. Then run `wait` for the agent's result. After a `review`, add `untilOutput: true`: the verdict and findings are in `output` of the thread's `state` record, and no `review-` record is made.
- **With the local command:** it cannot read the question, so give the user the record's `link` to open. `send` then passes their answer to the open question and waits for the result.

Answer only with what the user said. The result can be another question. The first record does not change: it still says `waitingForAnswer: true`.

Questions from T3 Code's own workflow runs are separate: `workflow` `questions` lists them, and `signal` answers one with its `runId`, its `name` as `wait`, and a `value` such as `{"choice": "approve"}`.

## More

- **Start Swamp workflows from T3 Code events:** "Start workflows from T3 Code events" in the README. T3 Code must also subscribe, and renew that every hour.
- **A method is refused for lack of a vault, or stores a secret:** "Secrets" in the README.
- **Retries, time limits, and how long records last:** "Operational limits" in the README.
- **See what the latest runs did:** `swamp report get @josh/t3code-summary --model <instance> --markdown`
