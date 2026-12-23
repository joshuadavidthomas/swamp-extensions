# Gaps between this extension and T3 Code

What T3 Code can do that `@josh/t3code` cannot. Add to this when you hit another
one.

Compared on 2026-12-23: extension `2026.12.16.1` (`origin/main`) against the MCP
tools an agent sees inside a thread, and the `t3` command, both from
`v0.1.18-nightly.20261222.6600`. This was a comparison of tool and command
definitions. Except for the entries marked **Hit**, nothing here was run.

An agent inside a thread may see tools that an outside MCP token does not. Check
that a tool is offered to outside callers before building on it.

## Missing from the extension

### Threads

| T3 Code                                       | What is missing here                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate_task`, `task_status`, `task_cancel` | Starting a child agent attached to a parent thread, then following or cancelling it. `runner` and `thread` only start top-level threads. **Hit:** a Swamp workflow cannot start investigators under the thread the owner is in; an agent in that thread has to. The same goes for scan readers, which now wait for that agent to start them. |
| `t3_thread_update`                            | Renaming a thread or regenerating its title.                                                                                                                                                                                                                                                                                                 |
| `t3_thread_transfer`                          | Forking a thread, merging one back, and checking transfers.                                                                                                                                                                                                                                                                                  |
| `create_threads`                              | Starting up to 20 threads in one call.                                                                                                                                                                                                                                                                                                       |
| `t3_worktree_handoff`, `t3_worktree_status`   | Moving a thread into a worktree. Both act on the calling thread only.                                                                                                                                                                                                                                                                        |
| `t3_workflow_stop`                            | Stopping a Claude workflow inside a thread without stopping the thread.                                                                                                                                                                                                                                                                      |
| `t3_attachment_discard`                       | Discarding an upload that was never sent.                                                                                                                                                                                                                                                                                                    |

### Arguments on tools the extension already uses

| Tool                                | Not offered                                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3_thread_launch`                  | `attachments`, `reviewPullRequest`, `delegatedFrom`, `workflowRun`, `notifyOnCompletion`, and starting an idle thread with no message. To send an image or PDF today, start the thread and then use `thread attach`. |
| `t3_thread_list`                    | `archived`, and `clientRequestId` to find a launch after a lost reply.                                                                                                                                               |
| `t3_thread_send_attachments`        | `clientRequestId`, so a retried `attach` can send twice.                                                                                                                                                             |
| `t3_environment_preferences_update` | `environmentName`.                                                                                                                                                                                                   |

`reviewPullRequest` and both `clientRequestId` arguments are new since the
recorded spec (`0.1.16`).
[Issue #20](https://github.com/joshuadavidthomas/swamp-extensions/issues/20)
tracks them.

### Other areas

| T3 Code                                                                                                                                | What is missing here                                        |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `create_issue`, `list_issues`, `read_issue`, `comment_on_issue`, `set_issue_state`, `link_issue`, `unlink_issue`, `list_thread_issues` | All issue support. `forge` covers pull requests only.       |
| `preview_snapshot`, `preview_act`, `preview_navigate`, `preview_evaluate`, `preview_wait_for`, recording, and the rest                 | Driving a page. `host` can only list, open, and close tabs. |
| `device_screenshot`                                                                                                                    | Seeing a device's screen. `host` can open and control one.  |
| `t3_environment_link`, `t3 environment link`                                                                                           | Linking another machine. `environment` can list and unlink. |

### Within the extension

- `runner` starts threads but cannot archive, settle, or interrupt them. That
  takes a `thread` instance bound to the same thread. **Hit:** one-off reader
  threads had to use `thread` so they could be archived afterwards.
- The extension does not do the MCP sign-in, or renew it when it expires after
  30 days. **Hit:** everything in the next section waits on a token the owner
  has to create.

## Missing only without an MCP token

These work with `url` and `token` set, but not through the local `t3` command.
The `t3` command has no equivalent, so the extension cannot add them by itself.
The README's transport table has the full list.

- `scratch`, `runtimeMode`, and `interactionMode` when starting a thread.
  **Hit:** a throwaway, restricted reader thread failed with "The local t3
  command cannot apply scratch, runtimeMode to t3_thread_launch."
- Interrupting, archiving, or settling a thread. **Hit**
- Sending in `steer` or `restart` mode, with `freshContext`, or with a retry
  key.
- Waiting for one named run after a newer one has started.
- Searching threads, listing every project's threads, and reading activity.
- Listing providers and models.
- Attachments, the message queue, and answering one question by id.
- Scheduled tasks, pull request links, widgets, and linked environments.

## In the `t3` command, but unused here

The extension could add these without a token.

| Command                                      | Today                                                                             |
| -------------------------------------------- | --------------------------------------------------------------------------------- |
| `t3 usage limits`, `tokens`, `cost`          | `ops usageSummary` needs a scoped token, and no method reads subscription limits. |
| `t3 mcp url`                                 | The owner copies the MCP address from Settings.                                   |
| `t3 environment name`, `t3 environment link` | No method.                                                                        |
| `t3 theme show`, `t3 theme clear`            | `readTheme` needs MCP, and nothing clears a theme.                                |

## Gaps in T3 Code itself, not in the harnesses it runs

- No thread setting takes an agent's tools away. **Hit:** a blind reader started
  through T3 Code had no guarantee that it saw only the image it was given. The
  harnesses can do this; T3 Code has no launch option for it. Its runtime modes
  only decide what needs approval.

  This is optional hardening. Telling the agent in the prompt to stay read only
  is enough for ordinary use.

  What a provider instance might do instead. None of these has been tried
  through T3 Code:

  | Harness     | Its own control                                                 | Way through T3 Code                                                                                                                                                                                    |
  | ----------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | Claude Code | `--disallowedTools`, `--tools`                                  | The instance's **Launch arguments**. In the `claude` command, adding `--disallowedTools "*"` after `--tools default` (which T3 Code sets) left no tools; adding a second `--tools ""` changed nothing. |
  | Codex       | `--disable <feature>`, `--config`                               | The instance's **Launch arguments**. T3 Code sets the sandbox for each turn, so do not rely on a sandbox argument.                                                                                     |
  | Antigravity | A `PreToolUse` hook in `.agents/hooks.json` that answers `deny` | No launch arguments field. The hook would go in the thread's folder. Workspace hooks fail open: if the hook breaks, the tool runs.                                                                     |

  A second instance of a provider, such as "Claude, reader", would keep these
  settings away from normal threads. `modelSelection.instanceId` already picks
  an instance, so the extension needs no change for that. It has no method to
  create or configure one. Denying every tool also removes T3 Code's own,
  including the one that returns `outputSchema` data.

## Left out because they only make sense inside a thread

`t3_submit_output` (the extension reads its result through `outputSchema`),
`request_secret`, `send_to_user`, `html_preview`, `html_render`,
`t3_background_wait`, `t3_feedback`, and `bindToCurrentThread: true` on a
scheduled task.
