# Cloudflare Artifacts

Hand a local Git checkout to an agent somewhere else, and get its work back as a patch, through [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), Cloudflare's Git storage.

`@josh/cloudflare-artifacts` adds methods for repos, tokens, and code transfer to Swamp's own type `@swamp/cloudflare/artifacts/namespaces`.

- `sendCheckout` sends the files as they are on disk, with staged, unstaged, and untracked changes. It changes nothing in the checkout or its `.git`.
- `fetchResult` turns the branch that the agent pushed into a patch. Applying it is up to you.

## Installation

```sh
swamp extension pull @josh/cloudflare-artifacts
```

It also installs `@swamp/cloudflare/artifacts`, which has the extended type. You need Swamp 20261026.182207.0 or newer, Git 2.32 or newer, and macOS or Linux.

## Usage

Make a Cloudflare API token with the permission Artifacts: Edit, and give it to Swamp. `namespace` is where the repos go, and `name` is only a label that the type asks for.

```sh
swamp vault put default CLOUDFLARE_API_TOKEN
swamp behavior create @swamp/cloudflare/artifacts/namespaces code \
  --global-arg name=code \
  --global-arg account_id=<your account id> \
  --global-arg namespace=default \
  --global-arg 'apiToken=${{ vault.get("default", "CLOUDFLARE_API_TOKEN") }}'
```

Use one repo for each task. Create it, send the checkout, and look at what was sent:

```sh
swamp behavior run code createRepo --input repo=my-task
swamp behavior run code sendCheckout --input repo=my-task --input "path=$PWD"
swamp data query 'behavior("code") && name == "snapshot-my-task"' --select content --single --json
```

The agent needs three fields of that record, and a token (see [Tokens](#tokens)):

| Field | Use |
| --- | --- |
| `remote` | The Git URL. |
| `branch`, `commit` | Where to start. The agent clones with `git clone --branch <branch> <remote>`. |
| `resultBranch` | Where to push. The work must be commits on top of `commit`. |

Then fetch the work, read it, and apply it in the checkout. This changes files on disk, but not the index or any branch:

```sh
swamp behavior run code fetchResult --input repo=my-task
swamp data query 'behavior("code") && name == "result-my-task"' \
  --select content.raw --single --json | jq -j . | git apply
```

Run the last command in the top folder of the checkout. If your Swamp repository is another folder, add `--repo-dir <folder>`. If you changed the same files since `sendCheckout`, `git apply` refuses the whole patch and changes nothing.

## Round trip with @josh/cloudflare-agents

The workflow `@josh/cloudflare-artifacts/code-task` does the whole round trip in
one run: creates the repo, sends the checkout, makes a write token, has an agent
work on it, and records the agent's branch as a patch.

It needs:

- this extension and `@josh/cloudflare-agents` (which installs the `runner`
  behavior), plus `@swamp/cloudflare/artifacts`, which came with this one
- a deployed Cloudflare Agents SDK app (see `@josh/cloudflare-agents`), or a
  local `wrangler dev` app, ready to take prompts
- a Cloudflare API token with Artifacts: Edit, and the app's `AGENT_TOKEN`, in a
  vault
- two behavior definitions: one for the Artifacts methods (default name `code`)
  and one for the runner (default name `agent`)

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

Run the workflow with the repo name, the checkout's top folder, and the prompt.
`code` and `agent` default to the behavior names above. The agent is the runner
behavior's `provider` (Pi unless set; `claude` and `codex` need an app deployed
with containers).

```sh
swamp workflow run @josh/cloudflare-artifacts/code-task \
  --input repo=my-task \
  --input "path=$PWD" \
  --input 'prompt=In greet.py, make greet() end its result with an exclamation mark. Also create CHANGES.md with one line that says: greet is louder.'
```

The run leaves `snapshot-my-task`, `token-my-task-write`, `run-my-task`, and
`result-my-task` in Swamp data. The write token reaches the `agent` step only as
its `codeToken` input; `createToken` keeps it in a vault and its record refers
to it. Read the result, then read the patch and apply it in the top folder of
the checkout:

```sh
swamp data query 'behavior("code") && name == "result-my-task"' \
  --select content --single --json

swamp data query 'behavior("code") && name == "result-my-task"' \
  --repo-dir <swamp repo> --select content.raw --single --json \
  | jq -j . > result.patch
git apply --check result.patch
git apply result.patch
```

If your Swamp repository is the checkout itself, `--repo-dir` can be left out.
If the files changed in the checkout since `sendCheckout`, `git apply` refuses
the whole patch and changes nothing. Read the patch before applying it.

## Methods

| Method | Arguments | Does |
| --- | --- | --- |
| `createRepo` | `repo`, `description`, `defaultBranch` | Creates a repo, or adopts the one with that name. |
| `getRepo` | `repo`, `allowMissing` | Records what a repo is. |
| `listRepos` | `search` | Records the repos of the namespace, 10,000 at most. |
| `deleteRepo` | `repo`, `id` | Deletes a repo, but only if its id is the recorded one or `id`. Succeeds when it is gone already. |
| `createToken` | `repo`, `scope` (`read`), `ttlSeconds` (3600) | Makes a token for one repo and keeps it in a vault. |
| `revokeTokens` | `repo`, `scope` | Revokes every active token of a repo. |
| `sendCheckout` | `repo`, `path`, `exclude`, `allowSecretFiles`, `timeoutMs` (10 minutes) | Sends a checkout as one commit. |
| `fetchResult` | `repo`, `branch`, `maxPatchBytes` (16 MiB), `timeoutMs` (10 minutes) | Fetches the work on the last sent checkout as a patch. |

Each method writes one record: `repo-<repo>`, `repos`, `token-<repo>-<scope>`, `revocation-<repo>`, `snapshot-<repo>`, or `result-<repo>`.

## What leaves the machine

`sendCheckout` sends every tracked file that is on disk and every untracked file that Git does not ignore. The record `snapshot-<repo>` lists them all in `files`, and those that you had not committed in `uncommitted`. Nothing else is sent: no history, no other branches or stashes, no author names, no ignored files.

A file that you committed and then deleted is not sent. Neither is the staged version of a file that you changed again. `path` and the local commit stay in Swamp's own record.

| What is there | What happens |
| --- | --- |
| A file whose name looks like a secret, such as `.env`, `id_ed25519`, or `*.pem` | The method fails before it sends anything. Leave it out with `exclude`, or send it with `allowSecretFiles`. Only names are checked, so a secret inside another file is sent. |
| Files in `exclude` | Not sent. The patch does not delete them. |
| Submodules | Only the commit id is sent. |
| Other Git repositories inside the checkout | Not sent. Listed in `nestedRepositories`. |
| Git LFS files | The pointer is sent, not the content. Git LFS does not need to be installed. |
| Files with another filter, such as git-crypt | Sent as they were committed. The method fails if one is new or changed, because its content may be decrypted. |
| Files hidden by a sparse checkout | Sent as they were committed. |
| A merge that is not finished | Sent with the conflict markers. Listed in `conflicts`. |
| No commits yet, a shallow clone, or a linked worktree | Works. |
| A partial clone | Works if the committed files were downloaded. Otherwise the method fails. |
| A file over 32 MiB, more than 64 MiB in total once packed, or more than 50,000 files and folders | The method fails before it sends anything. These are [Cloudflare's limits](https://developers.cloudflare.com/artifacts/platform/limits/). |
| SHA-256 repositories, and file names that are not UTF-8 | The method fails. |

`exclude` and `allowSecretFiles` take files and folders relative to `path`, not patterns. As JSON: `--input 'exclude=["notes", ".env"]'`.

## Results

`status` in `result-<repo>` says what was found:

| Status | Meaning |
| --- | --- |
| `missing` | Nobody has pushed the result branch yet. |
| `unchanged` | The branch is there, with the same files as the snapshot. |
| `changed` | `raw` has the patch. |

`files`, `raw`, `count`, and `base` mean the same as in `worktree_diff` of `@swamp/git`. `changes` also has the kind of each change and the number of lines.

Every `sendCheckout` gets new branches, so an old result is never taken for the result of a newer checkout. A branch that does not start from the snapshot is an error.

An agent can write anything into a patch. Read it before you apply it, especially changes to scripts, hooks, and build files.

On a disk that ignores case, which is usual on a Mac, `git apply` refuses a patch that changes only the case of a file's name. Rename the file yourself, or fetch the branch with Git.

## Tokens

`sendCheckout` and `fetchResult` make their own token for the one repo and revoke it when they are done. It is never stored. Git gets it in an environment variable, never in an argument, a URL, or a file.

`createToken` makes a token for somebody else. The record only refers to the vault. A workflow step can pass it on:

```yaml
token: ${{ data.latest("code", "token-my-task-write").attributes.token }}
```

The receiver gives it to Git without writing it down:

```sh
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
export GIT_CONFIG_VALUE_0="Authorization: Bearer $TOKEN"
```

Anything that runs in that environment can read the token, so keep it away from the agent's own tools where you can. A write token can change every branch of its repo.

Cloudflare also makes a write token for every new repo. This extension throws it away unseen, but it stays valid for a while. `revokeTokens` revokes it too.

## When something goes wrong

- Every method can be repeated. Repeating `sendCheckout` sends a new snapshot, and `fetchResult` then looks for the result of that one.
- A busy server and a failed connection are tried again a few times.
- Cancelling a method stops Git, revokes the token, and deletes the temporary folder. After `kill -9`, the folder `swamp-artifacts-*` stays in the system's temporary folder, and the token works until it expires, `timeoutMs` plus one minute after it was made.
- Creating a repo in a namespace that does not exist also creates the namespace, without a jurisdiction. If the global argument `jurisdiction` is set, `createRepo` and `sendCheckout` first check that the namespace has it. Run the type's own `create` method to make such a namespace.
- The type's own `delete` deletes the namespace, and Swamp then marks all records of the behavior as deleted.

Your Git configuration decides what is ignored and how lines end. It does not affect the connection, except for proxies and certificates: hooks, credential helpers, signing, and URL rewriting are off.

`CLOUDFLARE_API_BASE_URL` sends the added methods to another address, for tests. The type's own methods ignore it.
