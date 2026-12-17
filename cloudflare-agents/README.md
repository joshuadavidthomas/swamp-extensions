# Cloudflare Agents

Run prompts on a [Cloudflare Agents SDK](https://developers.cloudflare.com/agents/) app from Swamp. The package has two parts:

- `app/`, a Worker you deploy to your own Cloudflare account. It runs the [Pi](https://pi.dev) agent on Workers AI, with each conversation in its own Durable Object.
- `@josh/cloudflare-agents/runner`, a behavior that sends prompts to the app and records the answers.

The app keeps a run going by itself. Stop or kill Swamp at any moment, and a later call picks the run up without asking the model again.

This is an early version. It runs one agent, Pi, and gives it no tools, so it can only answer from the prompt. You deploy and update the app by hand.

## Installation

```sh
swamp extension pull @josh/cloudflare-agents
```

The extension needs Swamp 20261026.182207.0 or newer. The app needs Node.js 22.19 or newer to build, and a Cloudflare account with Workers AI.

## Deploy the app

Copy the app out of the extension, so that an update does not replace your changes:

```sh
cp -R .swamp/pulled-extensions/@josh/cloudflare-agents/files/app agent-app
cd agent-app
npm ci
```

The copy has no `.gitignore`. Before you commit it, ignore `node_modules/`, `.wrangler/`, `.dev.vars*`, and `.env*`.

Then make a token, deploy the app with it, and give it to Swamp. Wrangler reads the token from a file, which you delete afterwards:

```sh
(umask 077; echo "AGENT_TOKEN=$(openssl rand -hex 32)" > .env.deploy)
npx wrangler deploy --secrets-file .env.deploy
cd ..
sed 's/^AGENT_TOKEN=//' agent-app/.env.deploy | tr -d '\n' | swamp vault put default AGENT_TOKEN
rm agent-app/.env.deploy
```

Wrangler refuses the first deploy without the token. Later deploys keep it, so they need only `npx wrangler deploy`. The app refuses every request unless its `AGENT_TOKEN` has 16 or more characters.

`PI_MODEL` in `wrangler.json` is the model for prompts that name none. It takes the id of a [Workers AI model](https://developers.cloudflare.com/workers-ai/models/) that Pi knows.

To try the app without deploying it, put `AGENT_TOKEN=...` in `.dev.vars` and run `npx wrangler dev`. Workers AI always runs in your account, so prompts cost the same there.

## Run prompts

```sh
swamp behavior create @josh/cloudflare-agents/runner agent \
  --global-arg url=https://swamp-agents.example.workers.dev \
  --global-arg 'token=${{ vault.get("default", "AGENT_TOKEN") }}'
swamp behavior run agent run \
  --input name=haiku --input 'prompt=Write a haiku about queues.'
swamp data query 'behavior("agent") && name == "run-haiku"' --select content
```

| Method | Does |
| --- | --- |
| `run` | Sends a prompt and waits for its result. |
| `submit` | Sends a prompt and returns once the app has stored it. |
| `wait` | Collects the result of a run by `name`, or of the one recorded last. |

| Global argument | Meaning |
| --- | --- |
| `url` | Address of the app. It must be HTTPS, except on this machine (`localhost`), because HTTP would expose the token. |
| `token` | The app's `AGENT_TOKEN`. |
| `provider` | The agent. Only `pi` for now. |
| `defaultModel` | Model for prompts without a `model`. Without it, the app's `PI_MODEL` applies. |
| `timeoutMs` | Limit for one request, 30 seconds by default. `waitTimeoutMs` on `run` and `wait` limits the whole wait, 30 minutes by default. |

Every run starts a new conversation. A behavior runs one method at a time, so use `submit` to start several prompts before you wait for the first.

## Results

Each run has two records:

- `operation-<name>` has the prompt and how far it has come.
- `run-<name>` has the result. `output`, `exitCode`, `sessionId`, `usage`, and `capacityStop` mean the same as in `@swamp/agent-runner`. `operationId`, `status`, `reason`, `error`, `truncated`, and `model` say more about how it ended.

Prompts and answers are stored as plain text in Swamp's data, and in the app's Durable Objects, which nothing deletes yet. `usage.costUsd` is an estimate from Pi's price list, not your bill.

## When something goes wrong

A run's `name` is what makes it safe to repeat. While a run is unfinished, the same name and prompt continue it. Once it has finished, they start a new one. Without a `name`, one is made from the prompt and the model.

| What happens | What the method does |
| --- | --- |
| The run ends without an answer | It stores the result, with `exitCode: 1` and the `reason`, and then fails. |
| The wait runs out of time | It fails. The run carries on: use `wait`. |
| The method is cancelled | It stops waiting. The run carries on: use `wait`. |
| The network or the app fails while waiting | It tries again until `waitTimeoutMs` is over. |
| The network or the app fails while sending | It tries 5 times, then fails. `wait` sends the prompt again. The app runs it only once. |
| The network or the app fails when `wait` is called on a finished run | It tries 5 times, then fails, because the app may have a newer run. The old result is still in Swamp's data. |
| 401 or 403 | It fails at once. Fix `token`, then use `wait`. |
| 404, another protocol version, or a reply that is not the app's | It fails at once. Fix `url` or deploy the app that came with this version, then use `wait`. |
| The app refuses the prompt, for example for an unknown model | It fails and marks the run `refused`. Run it again with other arguments. |
| The app no longer has a run that it accepted | It fails and marks the run `lost`. It does not run the prompt again by itself. |
| `url` changed while a run was unfinished | It does not send the prompt to the new app. Set `url` back to finish the run. |

### After a killed process

Swamp's default datastore saves what a method wrote only when the method ends. If the process is killed outright, for example by `kill -9` or a power cut, the records of that call are gone, but the run is still in the app. Give its name to find it:

```sh
swamp behavior run agent wait --input name=haiku
```

If `wait` reports that there is no such run, the prompt was never sent. Repeat the same `run` to send it. Repeating `run` also works if the prompt was sent: it continues the run that the app has.

`wait` without a name cannot see such a run, and returns the newest one on record. In a Swamp workflow, use `submit` and `wait` as two steps: the first step's records are saved before the second starts.

The app knows a run by the behavior's id, the name, and the runs recorded before it. A second copy of a repository with the same behavior but without its data can therefore get the answer of a run that the first copy made under the same name and prompt.

## The app's HTTP API

Every request needs `Authorization: Bearer <AGENT_TOKEN>`, and every response is JSON with `protocol: 1`. Failures have an `error` with a `code` and a `message`.

| Request | Response |
| --- | --- |
| `GET /v1/info` | The app's name, agents, and default models. |
| `POST /v1/agents/pi-agent/<session>/operations` with `operationId`, `prompt`, and optionally `model` | 202 with a `receipt` once the prompt is stored, before the model runs. Sending it again returns 200 with `accepted: false`. |
| `GET /v1/agents/pi-agent/<session>/operations/<operationId>?waitMs=25000` | The `operation`, whose `status` is `queued`, `running`, `done`, or `unanswered`. It answers after `waitMs` at the latest, which can be at most 25 seconds. An unknown operation is a 404 with the code `operation_not_found`. |
| `GET /v1/agents/pi-agent/<session>/transcript` | The conversation's `messages`. |

A session keeps the model of its first prompt. The app has no WebSocket routes.
