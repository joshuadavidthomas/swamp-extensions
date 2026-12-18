# Cloudflare Artifacts

Hand a local Git checkout to an agent somewhere else, and get its work back as a patch, through [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), Cloudflare's Git storage.

`@josh/cloudflare-artifacts` adds methods for repos, tokens, and sending a checkout to Swamp's own type `@swamp/cloudflare/artifacts/namespaces`, and ships a workflow that does the round trip using `@josh/cloudflare-agents` and `@swamp/git`.

- `sendCheckout` copies the files as they are on disk into one root commit in a throwaway repo. It sends no history and changes nothing in the checkout.
- The bundled workflow lets an agent work on that copy, records the result branch as a patch with `@swamp/git`, and deletes the repo whether the task worked or failed.

## Installation

```sh
swamp extension pull @josh/cloudflare-artifacts
```

It also installs `@swamp/cloudflare/artifacts`, which has the extended type, and `@swamp/git`. You need Swamp 20261026.182207.0 or newer, Git 2.32 or newer, and macOS or Linux.

## Usage

Make a Cloudflare API token with the permission Artifacts: Edit, and give it to Swamp. `namespace` is where the repos go, and `name` is only a label that the type asks for. If the bundled workflow hands the repo to a `@josh/cloudflare-agents` app, `namespace` must be the same Artifacts namespace that the app's Artifacts binding uses.

```sh
swamp vault put default CLOUDFLARE_API_TOKEN
swamp behavior create @swamp/cloudflare/artifacts/namespaces code \
  --global-arg name=code \
  --global-arg account_id=<your account id> \
  --global-arg namespace=default \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}'
```

Use a fresh repo for each task. Create it, send the checkout, and look at what was sent:

```sh
swamp behavior run code createRepo --input repo=my-task
swamp behavior run code sendCheckout --input repo=my-task --input "path=$PWD"
swamp data query 'behavior("code") && name == "snapshot-my-task"' --select content --single --json
```

The snapshot record names the repo, its remote, the commit, the branch that
holds it, and the branch on which the result is expected:

| Field | Meaning |
| --- | --- |
| `repo` | The repo's name in the namespace. |
| `remote` | The repo's Git URL, without credentials. |
| `commit`, `branch` | The root commit of the checkout's files and the default branch that holds it. |
| `resultBranch` | The branch on which the agent's work is expected, unique to this snapshot. |
| `files`, `count`, `bytes` | What was sent, and its uncompressed size. |
| `excluded`, `allowedSecretFiles` | Files left out by `exclude`, and secret-looking files sent with `allowSecretFiles`. |

## Round trip with @josh/cloudflare-agents

The workflow `@josh/cloudflare-artifacts/code-task` does the whole round trip in one run: creates the repo, copies the checkout, has an agent work on the copy, makes a read token, clones the result branch with `@swamp/git`, records its diff from the snapshot commit as a patch, and deletes the repo.

It needs:

- this extension, which installs `@swamp/cloudflare/artifacts` and `@swamp/git`
- `@josh/cloudflare-agents` (which installs the `runner` behavior)
- a deployed Cloudflare Agents SDK app (see `@josh/cloudflare-agents`), or a local `wrangler dev` app, ready to take prompts
- a Cloudflare API token with Artifacts: Edit, and the app's `AGENT_TOKEN`, in a vault
- the app's Artifacts binding on the same namespace as the `code` behavior's `namespace` global argument
- two behavior definitions: one for the Artifacts methods (default name `code`) and one for the runner (default name `agent`)

Create the definitions (use other names if you like and pass them as inputs):

```sh
swamp vault put default CLOUDFLARE_API_TOKEN
swamp vault put default AGENT_TOKEN

swamp behavior create @swamp/cloudflare/artifacts/namespaces code \
  --global-arg name=code \
  --global-arg account_id=<your account id> \
  --global-arg namespace=default \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}'

swamp behavior create @josh/cloudflare-agents/runner agent \
  --global-arg url=https://swamp-agents.example.workers.dev \
  --global-arg 'token=${{ vault.get("default", "AGENT_TOKEN") }}'
```

Run the workflow with the repo name, the checkout's top folder, and the prompt. `code` and `agent` default to the behavior names above. The agent is the runner behavior's `provider` (Pi unless set; `claude` and `codex` need an app deployed with containers).

```sh
swamp workflow run @josh/cloudflare-artifacts/code-task \
  --input repo=my-task \
  --input "path=$PWD" \
  --input 'prompt=In greet.py, make greet() end its result with an exclamation mark. Also create CHANGES.md with one line that says: greet is louder.'
```

The task job runs `createRepo`, `sendCheckout`, the agent's `run`, `createToken` with `scope: read`, `@swamp/git` `clone` of the result branch into `/tmp/cloudflare-artifacts-<run id>`, and `@swamp/git` `diff` of the result branch against the snapshot commit. A separate cleanup job runs `deleteRepo` with a `completed` dependency, so the throwaway repo is deleted whether the task worked or failed. The scratch clone stays at `/tmp/cloudflare-artifacts-<run id>` and can be removed after the run.

The workflow gives the agent only the repo's name, the snapshot commit, and the result branch (`codeRepo`, `codeCommit`, and `codeBranch`). The agents app looks the repo up in its own Artifacts binding and mints its own short-lived tokens for cloning and pushing, so no write token passes through the workflow. The repo's namespace must therefore be the same namespace the agents app's Artifacts binding uses; if the namespaces differ, the app cannot find the repo. `createToken` with `scope: read` keeps its token in a vault and its record refers to it. `@swamp/git` keeps its diff for only the length of a run, so the workflow sets `dataOutputOverrides` on the diff to keep it for 30 days. The run leaves `snapshot-my-task`, `token-my-task-read`, `run-my-task`, and the diff in the `code-task-diff` behavior's `diff` data. Read the patch and apply it in the top folder of the checkout:

```sh
swamp data query 'behavior("code-task-diff") && name == "diff"' \
  --repo-dir <swamp repo> --select content.raw --single --json \
  | jq -j . > result.patch
git apply --check result.patch
git apply result.patch
```

If your Swamp repository is the checkout itself, `--repo-dir` can be left out. If the files changed in the checkout since `sendCheckout`, `git apply` refuses the whole patch and changes nothing. Read the patch before applying it. `@swamp/git` `diff` produces a plain `git diff`: a binary file appears as a "Binary files differ" line without its contents, so read or copy those files separately.

## Methods

| Method | Arguments | Does |
| --- | --- | --- |
| `createRepo` | `repo`, `description`, `defaultBranch` | Creates a repo, or adopts the one with that name. |
| `getRepo` | `repo`, `allowMissing` | Records what a repo is. |
| `listRepos` | `search` | Records the repos of the namespace, 10,000 at most. |
| `deleteRepo` | `repo`, `id` | Deletes a repo, but only if its id is the recorded one or `id`. Succeeds when it is gone already. |
| `createToken` | `repo`, `scope` (`read`), `ttlSeconds` (3600) | Makes a token for one repo and keeps it in a vault. |
| `revokeTokens` | `repo`, `scope` | Revokes every active token of a repo. |
| `sendCheckout` | `repo`, `path`, `exclude`, `allowSecretFiles`, `timeoutMs` (10 minutes) | Copies a checkout's files into one root commit in the repo. |

Each method writes one record: `repo-<repo>`, `repos`, `token-<repo>-<scope>`, `revocation-<repo>`, or `snapshot-<repo>`.

## What leaves the machine

`sendCheckout` takes the paths that `git ls-files --cached --others --exclude-standard` lists in the checkout's top folder, minus tracked files that no longer exist on disk, minus `exclude`. It copies those files into a temporary Git repository as one root commit, then pushes it to the repo's default branch. The local checkout is only read: its working tree, index, branches, and `.git` are never changed.

A fresh repo has no default branch yet, so pushing the root commit creates it. Use a new repo name for each task; pushing a new root commit onto a repo that already has a default branch fails as a non-fast-forward push.

| What is there | What happens |
| --- | --- |
| A file whose name looks like a secret, such as `.env`, `id_ed25519`, or `*.pem` | The method fails before it sends anything. Leave it out with `exclude`, or send it with `allowSecretFiles`. Only names are checked, so a secret inside another file is sent. |
| Files in `exclude` | Not sent. |
| Ignored files, and tracked files deleted from disk | Not sent. |
| Untracked files that Git does not ignore | Sent as they are on disk. |
| Staged content that differs from the file on disk | The file on disk is sent. No staging state, history, branches, or stashes are sent. |
| A nested Git repository or submodule folder | Not sent. |
| A file over 32 MiB or more than 50,000 Git objects | The method fails before it pushes. These are [Cloudflare's limits](https://developers.cloudflare.com/artifacts/platform/limits/). A push over 64 MiB in total is refused by Artifacts, and Git's error is shown. |
| SHA-256 repositories and file names that are not UTF-8 | The method fails. |

`exclude` and `allowSecretFiles` take files and folders relative to `path`, not patterns. As JSON: `--input 'exclude=["notes", ".env"]'`.

Git builds the commit in a temporary repository with its own author identity, turns off hooks and fsmonitor, and gives the push no credential helper. A `.gitattributes` file in the checkout can still affect how line endings are stored.

## Tokens

`sendCheckout` makes its own token for the one repo and revokes it when it is done. It is never stored. Git gets it in a configuration environment variable, never in an argument, a URL, or a log.

`createToken` makes a token for somebody else. The record only refers to the vault. A workflow step can pass it on:

```yaml
token: ${{ data.latest("code", "token-my-task-write").attributes.token }}
```

The receiver gives it to Git without writing it down:

```sh
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
export GIT_CONFIG_VALUE_0="Authorization: Bearer $TOKEN"
```

Anything that runs in that environment can read the token, so keep it away from the agent's own tools where you can. A write token can change every branch of its repo. The bundled workflow gives the agent no token: the agents app mints its own short-lived tokens from its Artifacts binding. The workflow gives `@swamp/git` only a read token to clone the result.

Cloudflare also makes a write token for every new repo. This extension throws it away unseen, but it stays valid for a while. `revokeTokens` revokes it too.

## When something goes wrong

- Cloudflare API calls are tried again a few times when the server is busy. A failed Git push is not retried: the method fails with Git's error, and can be run again.
- Cancelling a method stops Git, revokes the token, and deletes the temporary folder. After `kill -9`, the folder `swamp-artifacts-*` stays in the system's temporary folder, and the token works until it expires, `timeoutMs` plus one minute after it was made.
- Creating a repo in a namespace that does not exist also creates the namespace, without a jurisdiction. If the global argument `jurisdiction` is set, `createRepo` and `sendCheckout` first check that the namespace has it. Run the type's own `create` method to make such a namespace.
- The type's own `delete` deletes the namespace, and Swamp then marks all records of the behavior as deleted.

`CLOUDFLARE_API_BASE_URL` sends the added methods to another address, for tests. The type's own methods ignore it.
