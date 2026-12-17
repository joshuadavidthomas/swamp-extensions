# Cloudflare Agents

Run prompts on a
[Cloudflare Agents SDK](https://developers.cloudflare.com/agents/) app from
Swamp. The package has two parts:

- `app/`, a Worker you deploy to your own Cloudflare account. It runs the
  [Pi](https://pi.dev) agent on Workers AI, with each conversation in its own
  Durable Object.
- `@josh/cloudflare-agents/runner`, a behavior that sends prompts to the app and
  records the answers.

The app keeps a run going by itself. Stop or kill Swamp at any moment, and a
later call picks the run up without asking the model again.

The agent can also work on code: give it a commit in a Git repository, and it
edits files there and pushes its changes to a branch. It cannot run anything, so
tests and builds are yours to run.

This is an early version. It has one agent, Pi. You deploy and update the app by
hand.

## Installation

```sh
swamp extension pull @josh/cloudflare-agents
```

The extension needs Swamp 20261026.182207.0 or newer. The app needs Node.js
22.19 or newer to build, and a Cloudflare account with Workers AI.

## Deploy the app

Copy the app out of the extension, so that an update does not replace your
changes:

```sh
cp -R .swamp/pulled-extensions/@josh/cloudflare-agents/files/app agent-app
cd agent-app
npm ci
```

The copy has no `.gitignore`. Before you commit it, ignore `node_modules/`,
`.wrangler/`, `.dev.vars*`, and `.env*`.

Then make a token, deploy the app with it, and give it to Swamp. Wrangler reads
the token from a file, which you delete afterwards:

```sh
(umask 077; echo "AGENT_TOKEN=$(openssl rand -hex 32)" > .env.deploy)
npx wrangler deploy --secrets-file .env.deploy
cd ..
sed 's/^AGENT_TOKEN=//' agent-app/.env.deploy | tr -d '\n' | swamp vault put default AGENT_TOKEN
rm agent-app/.env.deploy
```

Wrangler refuses the first deploy without the token. Later deploys keep it, so
they need only `npx wrangler deploy`. The app refuses every request unless its
`AGENT_TOKEN` has 16 or more characters.

`PI_MODEL` in `wrangler.json` is the model for prompts that name none. It takes
the id of a
[Workers AI model](https://developers.cloudflare.com/workers-ai/models/) that Pi
knows.

To try the app without deploying it, put `AGENT_TOKEN=...` in `.dev.vars` and
run `npx wrangler dev`. Workers AI always runs in your account, so prompts cost
the same there.

## Run prompts

```sh
swamp behavior create @josh/cloudflare-agents/runner agent \
  --global-arg url=https://swamp-agents.example.workers.dev \
  --global-arg 'token=${{ vault.get("default", "AGENT_TOKEN") }}'
swamp behavior run agent run \
  --input name=haiku --input 'prompt=Write a haiku about queues.'
swamp data query 'behavior("agent") && name == "run-haiku"' --select content
```

| Method   | Does                                                                 |
| -------- | -------------------------------------------------------------------- |
| `run`    | Sends a prompt and waits for its result.                             |
| `submit` | Sends a prompt and returns once the app has stored it.               |
| `wait`   | Collects the result of a run by `name`, or of the one recorded last. |

| Global argument | Meaning                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `url`           | Address of the app. It must be HTTPS, except on this machine (`localhost`), because HTTP would expose the token.                |
| `token`         | The app's `AGENT_TOKEN`.                                                                                                        |
| `provider`      | The agent. Only `pi` for now.                                                                                                   |
| `defaultModel`  | Model for prompts without a `model`. Without it, the app's `PI_MODEL` applies.                                                  |
| `timeoutMs`     | Limit for one request, 30 seconds by default. `waitTimeoutMs` on `run` and `wait` limits the whole wait, 30 minutes by default. |

A behavior runs one method at a time, so use `submit` to start several prompts
before you wait for the first.

Every run starts a new conversation, unless you give it a `session`: the
`sessionId` of an earlier result. The agent then sees what was said before. A
session keeps the model of its first prompt.

## Work on code

Any Git repository with an HTTPS address works. Push what the agent should start
from to a branch there, and name the commit:

```sh
swamp behavior run agent run \
  --input name=fix-typo \
  --input 'prompt=Fix the typo in the first heading of README.md.' \
  --input codeRemote=https://git.example.com/me/project.git \
  --input 'codeToken=${{ vault.get("default", "GIT_TOKEN") }}' \
  --input codeCommit=0123456789abcdef0123456789abcdef01234567
```

| Argument     | Meaning                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `codeRemote` | Address of the repository, without credentials in it.                                                                      |
| `codeToken`  | Token that can read the repository and push to it. Make it short-lived and for this one repository.                        |
| `codeCommit` | Full id of the commit to start from. A branch there must have it.                                                          |
| `codeBranch` | Branch for the result, `agent/<operation id>` by default. It must not exist yet, or be at `codeCommit`. Nothing is forced. |

The app clones the commit, lets the agent work, and pushes all changes as one
commit on top of `codeCommit`. A run is finished only when the push is. `code`
in the result then has:

- `changed`: whether the agent changed anything. If not, nothing is pushed. That
  is not an error.
- `startCommit`, `branch`, and `commit`: where the changes are. For a diff,
  fetch the branch and run `git diff <startCommit> <commit>`.
- `changedFiles` and `changedFileCount`.

If the agent stops without an answer, the method fails, but what it changed
until then is still pushed.

For a follow-up on the same work, give the `sessionId` as `session` and the last
result's `code.commit` as `codeCommit`. `codeBranch` can stay the same. The app
deletes the files after each run and clones again, so you can also commit in
between. A session is either for code or not, and works on one run at a time.

### What the agent can do

It has tools to read, list, find, search, write, edit, and delete files in the
repository. It has no shell, so it cannot run tests, builds, package managers,
or Git, and it cannot rename files or make them executable. It writes a move as
a new file and a deletion. That would take a container next to the app, which
this version does not have.

It also cannot:

- open symbolic links, or write more than 2 MiB to a file at once.
- see other branches or the history, only the files of the one commit.
- see the content of submodules and Git LFS files. They stay as they are.
- return new files that `.gitignore` excludes.
- take more than 200 turns in one run.

A repository can talk the agent into things, for example with instructions in a
file. The worst it can do is change files on the result branch. Read the diff
before you use it, above all changes to scripts and build files.

### Limits

The app downloads at most 10 MiB for a commit, which is its size as Git packs
it, without history. Above that, a run fails with `clone_too_large`. The largest
one tested had 9.2 MiB, with 1,496 files of 44 MB in total. One of 4,000 files
and 29 MB needed 4 seconds for everything but the model. Both ran in
`wrangler dev`, not at Cloudflare. The limit is there because a Durable Object
has 128 MB of memory, and Git needs about four times the download.

Only repositories with SHA-1 ids work, which nearly all have.

### The Git token

- **In Swamp** it is never stored. A vault reference is recorded as a reference.
- **In the app** it is stored encrypted while the run needs it, and deleted when
  the run ends in any way. The key comes from `AGENT_TOKEN`.
- **The agent** never sees it. Its tools reach only the checked-out files, and
  Git's own folder is out of their reach too.
- The app sends it only to `codeRemote`, and follows no redirect. It refuses
  addresses that are not HTTPS, contain credentials, or point to an IP address
  or a private name.

Since nothing keeps the token, you give it again when a run has to send it
again:

| What happened                               | What to do                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Swamp was stopped, and the app has the run  | `wait`, without a token. The app has it.                                                   |
| Swamp was stopped before it sent the prompt | Repeat the same `run`. If the operation is on record, `wait` also works, with `codeToken`. |
| Cloning or pushing failed                   | `wait` with `codeToken`, or the same `run`. The agent is not asked again.                  |

After `kill -9`, a run with a `session` needs that `session` on `wait` too.

## Results

Each run has two records:

- `operation-<name>` has the prompt and how far it has come.
- `run-<name>` has the result. `output`, `exitCode`, `sessionId`, `usage`, and
  `capacityStop` mean the same as in `@swamp/agent-runner`. `operationId`,
  `status`, `reason`, `error`, `truncated`, and `model` say more about how it
  ended. `code` says what happened to the code.

Prompts and answers are stored as plain text in Swamp's data, and in the app's
Durable Objects, which nothing deletes yet. `usage.costUsd` is an estimate from
Pi's price list, not your bill.

## When something goes wrong

A run's `name` is what makes it safe to repeat. While a run is unfinished, the
same name and prompt continue it. Once it has finished, they start a new one.
Without a `name`, one is made from the prompt and the model.

| What happens                                                         | What the method does                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| The run ends without an answer                                       | It stores the result, with `exitCode: 1` and the `reason`, and then fails.                                   |
| The code cannot be cloned or pushed                                  | It stores the result, with the agent's answer if there is one, and then fails. See below.                    |
| The wait runs out of time                                            | It fails. The run carries on: use `wait`.                                                                    |
| The method is cancelled                                              | It stops waiting. The run carries on: use `wait`.                                                            |
| The network or the app fails while waiting                           | It tries again until `waitTimeoutMs` is over.                                                                |
| The network or the app fails while sending                           | It tries 5 times, then fails. `wait` sends the prompt again. The app runs it only once.                      |
| The network or the app fails when `wait` is called on a finished run | It tries 5 times, then fails, because the app may have a newer run. The old result is still in Swamp's data. |
| 401 or 403                                                           | It fails at once. Fix `token`, then use `wait`.                                                              |
| 404, another protocol version, or a reply that is not the app's      | It fails at once. Fix `url` or deploy the app that came with this version, then use `wait`.                  |
| The app refuses the prompt, for example for an unknown model         | It fails and marks the run `refused`. Run it again with other arguments.                                     |
| The app no longer has a run that it accepted                         | It fails and marks the run `lost`. It does not run the prompt again by itself.                               |
| `url` changed while a run was unfinished                             | It does not send the prompt to the new app. Set `url` back to finish the run.                                |

### Problems with code

`reason` in the result names the step and what went wrong. After each of these,
`wait` with `codeToken` goes on from the failed step:

| `reason`                                       | Meaning                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `clone_commit_not_found`                       | No branch of the repository has `codeCommit`. Push it first.                                                           |
| `clone_too_large`                              | The commit is over the [limit](#limits).                                                                               |
| `clone_branch_exists`                          | `codeBranch` exists and is not at `codeCommit`. Use another branch, in a new `run`.                                    |
| `push_branch_exists`                           | Somebody pushed to `codeBranch` during the run. It is left as it is. Delete it or move it away, and then go on.        |
| `clone_token_refused`, `push_token_refused`    | The token expired, or does not allow this.                                                                             |
| `clone_failed`, `commit_failed`, `push_failed` | Something else, which `error` describes. If it looked temporary, such as a server that is down, the app tried 5 times. |
| `..._interrupted`                              | The app was stopped again and again in this step, for example because the repository takes too much memory.            |
| `..._token_missing`                            | The app no longer has the token, for example because `AGENT_TOKEN` was changed during the run.                         |

A run whose changes were not pushed keeps them in its session, which takes no
other prompt until the push has worked. To give up on it, start a `run` without
that `session`.

### After a killed process

Swamp's default datastore saves what a method wrote only when the method ends.
If the process is killed outright, for example by `kill -9` or a power cut, the
records of that call are gone, but the run is still in the app. Give its name to
find it:

```sh
swamp behavior run agent wait --input name=haiku
```

If `wait` reports that there is no such run, the prompt was never sent. Repeat
the same `run` to send it. Repeating `run` also works if the prompt was sent: it
continues the run that the app has.

`wait` without a name cannot see such a run, and returns the newest one on
record. In a Swamp workflow, use `submit` and `wait` as two steps: the first
step's records are saved before the second starts.

The app knows a run by the behavior's id, the name, and the runs recorded before
it. A second copy of a repository with the same behavior but without its data
can therefore get the answer of a run that the first copy made under the same
name and prompt.

## The app's HTTP API

Every request needs `Authorization: Bearer <AGENT_TOKEN>`, and every response is
JSON with `protocol: 2`. Failures have an `error` with a `code` and a `message`.

| Request                                                                                                         | Response                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v2/info`                                                                                                  | The app's name, agents, and default models.                                                                                                                                                                                             |
| `POST /v2/agents/pi-agent/<session>/operations` with `operationId`, `prompt`, and optionally `model` and `code` | 202 with a `receipt` once the prompt is stored, before the model runs. Sending it again returns 200 with `accepted: false`.                                                                                                             |
| `GET /v2/agents/pi-agent/<session>/operations/<operationId>?waitMs=25000`                                       | The `operation`, whose `status` is `queued`, `running`, `done`, `unanswered`, or `failed`. It answers after `waitMs` at the latest, which can be at most 25 seconds. An unknown operation is a 404 with the code `operation_not_found`. |
| `POST /v2/agents/pi-agent/<session>/operations/<operationId>/retry` with `token`                                | A `receipt`. A `failed` operation goes on from the step that failed, with this token. A running one uses the token from now on. A finished one is left as it is.                                                                        |
| `GET /v2/agents/pi-agent/<session>/transcript`                                                                  | The conversation's `messages`.                                                                                                                                                                                                          |

`code` has `remote`, `token`, `commit`, and `branch`. An operation on code has a
`code` too, with its `phase` while it runs and the result afterwards, and a
`failure` with `step`, `reason`, and `message` if it failed. The app has no
WebSocket routes.

A Git server on your own machine works only with
`npx wrangler dev --var ALLOW_LOCAL_REMOTES:true`. Never deploy with it.
