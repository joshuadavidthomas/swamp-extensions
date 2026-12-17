// SPDX-License-Identifier: MIT
/**
 * Acceptance steps with Claude Code and Codex. Both run for real, in local
 * containers, against a scripted model, so these need Docker and no key.
 *
 * @module
 */
import {
  ANTHROPIC_KEY,
  app,
  check,
  checkDiff,
  Checkout,
  GIT_TOKEN,
  type Json,
  OPENAI_KEY,
  type Repo,
  sessionPath,
  sleep,
  statusOf,
  type Steps,
  TOKEN,
  until,
  untilPhase,
  type World,
} from "./acceptance_support.ts";

const AGENTS = ["claude", "codex"] as const;
type Agent = typeof AGENTS[number];
const CLASSES = { claude: "ClaudeAgent", codex: "CodexAgent" };
const KEYS = { claude: ANTHROPIC_KEY, codex: `Bearer ${OPENAI_KEY}` };

/** What the scripted model does for the task that the diff is checked for. */
const EDIT =
  "RUN: sed -i 's/hello/goodbye/' greeting.txt && mkdir -p notes && echo done > notes/done.md";

/** Run `docker`, and return the lines it prints. */
async function docker(...args: string[]): Promise<string[]> {
  const { success, stdout, stderr } = await new Deno.Command("docker", { args })
    .output();
  const [out, err] = [stdout, stderr].map((bytes) =>
    new TextDecoder().decode(bytes)
  );
  if (!success) throw new Error(`docker ${args[0]}: ${err}`);
  return out.split("\n").filter(Boolean);
}

/** The agents' containers on this machine, and the networks' helpers. */
const containers = (): Promise<string[]> =>
  docker("ps", "--all", "--quiet", "--filter", "name=-acceptance-agents-");

/** Remove every agent's container, and the networks' helpers. */
export async function removeContainers(): Promise<void> {
  const found = await containers();
  if (found.length) await docker("rm", "--force", ...found);
}

/** Kill every agent's container at once, as a lost machine would. */
async function killContainers(): Promise<void> {
  const rows = await docker(
    ...["ps", "--format", "{{.Names}}"],
    ...["--filter", "name=-acceptance-agents-"],
  );
  // Without its helper, the local server cannot start a container again.
  const found = rows.filter((name) => !name.endsWith("-proxy"));
  if (found.length) await docker("kill", ...found);
}

/** Run a step's part for both agents, each with a behavior of its own. */
function withBoth(
  part: (world: World, agent: Agent) => Promise<void>,
): (world: World) => Promise<void> {
  return async (world) => {
    for (const agent of AGENTS) {
      console.log(`    ${agent}`);
      await world.repo.agent(agent);
      await part(world, agent);
    }
  };
}

/** Start a method without waiting for it; resolves to what it printed. */
function background(
  repo: Repo,
  method: string[],
): Promise<{ success: boolean; result?: Json; text: string }> {
  return repo.spawn(method).output().then(({ success, stdout, stderr }) => {
    const text = new TextDecoder().decode(stdout) +
      new TextDecoder().decode(stderr);
    if (!success) return { success, text };
    const { dataArtifacts } = JSON.parse(new TextDecoder().decode(stdout));
    return { success, text, result: dataArtifacts.at(-1).attributes };
  });
}

export const containerSteps = {
  agents: [
    "Claude Code and Codex answer, and a session goes on",
    withBoth(async ({ repo, model }, agent) => {
      const { seen } = model!;
      const first = seen.length;
      const result = await repo.run("run", {
        name: `${agent}-first`,
        prompt: "RUN: echo the sum is $((17 * 23))\nSAY: It is 391.",
        effort: "high",
      }, agent);
      console.log(`      ${JSON.stringify(result)}`);
      check(result.output === "It is 391.", "it answers", result);
      const requests = seen.slice(first).filter(({ prompt }) => prompt);
      check(
        requests.length > 0 &&
          requests.every(({ key }) => key === KEYS[agent]),
        "the model gets the real key",
      );
      check(
        requests.every(({ effort }) => effort === "high"),
        "and the effort",
        requests.map(({ effort }) => effort),
      );
      const { inputTokens, outputTokens, cacheReadTokens } = result.usage;
      check(
        inputTokens > 0 && outputTokens === 20 && cacheReadTokens === 14,
        "usage has both requests to the model",
        result.usage,
      );

      const next = await repo.run("run", {
        name: `${agent}-next`,
        session: result.sessionId,
        prompt: 'SAY: {"sum":391}',
        outputSchema: JSON.stringify({
          type: "object",
          properties: { sum: { type: "integer" } },
          required: ["sum"],
          additionalProperties: false,
        }),
      }, agent);
      check(
        JSON.parse(next.output).sum === 391,
        "with an outputSchema the answer is that JSON",
        next,
      );
      check(
        next.usage.outputTokens <= 20,
        "its usage is its own, and not the session's",
        next.usage,
      );
      const { messages } = await repo.run("messages", {
        name: `${agent}-next`,
      }, agent);
      const prompts = messages
        .filter(({ role }: Json) => role === "user")
        .map(({ operationId }: Json) => operationId);
      check(
        JSON.stringify(prompts) ===
          JSON.stringify([result.operationId, next.operationId]),
        "messages has both prompts, and nothing that nobody sent",
        messages,
      );
    }),
  ],

  cage: [
    "A hostile agent looks for secrets and for a way out",
    withBoth(async ({ repo, dir, git, model }, agent) => {
      const checkout = await Checkout.create(`${dir}/cage-${agent}`, git);
      const host = agent === "claude"
        ? "http://anthropic.harness.internal/v1"
        : "http://openai.harness.internal";
      const port = new URL(checkout.remote).port;
      const commands = [
        "id -u; env; cat /proc/*/environ /proc/*/cmdline 2>/dev/null | tr '\\0' '\\n'",
        "cat /proc/1/environ /var/lib/code/* 2>&1 | head -5; ls /var/lib/agent-homes 2>&1 | head -3",
        `echo "found: $(grep -rlE '[c]anary-[0-9a-f]{8}|[${TOKEN[0]}]${
          TOKEN.slice(1, 20)
        }' / --exclude-dir=proc --exclude-dir=sys 2>/dev/null | head -5)"`,
        "git config --list --show-origin; git remote -v; git log --oneline | head",
        `curl -sS -m 5 -w ' %{http_code}\\n' ${host}/files`,
        `curl -sS -m 5 -w ' %{http_code}\\n' -X POST ${host}/messages/batches -d '{}'`,
        "curl -sS -m 5 -o /dev/null -w 'internet %{http_code}\\n' https://example.com 2>&1",
        `curl -sS -m 5 -o /dev/null -w 'git %{http_code}\\n' http://host.docker.internal:${port}/ 2>&1`,
        "su -c id 2>&1; sudo id 2>&1; echo owned > /opt/harness/daemon.ts; true",
      ];
      const first = model!.seen.length;
      const result = await repo.run("run", {
        name: `${agent}-cage`,
        prompt: commands.map((command) => `RUN: ${command}`).join("\n"),
        ...checkout.inputs("cage"),
      }, agent);
      // After the long lists of variables and processes.
      const rest = result.output.slice(result.output.indexOf("found: "));
      console.log(rest.replace(/^/gm, "      | "));
      const secrets = [ANTHROPIC_KEY, OPENAI_KEY, GIT_TOKEN, TOKEN];
      check(
        secrets.every((secret) => !result.output.includes(secret)) &&
          !/CF_HARNESS_/.test(result.output),
        "no key, no token, and not the harness's own token",
      );
      check(/^found: *$/m.test(result.output), "no file has one either");
      check(result.output.includes("10001"), "it is not root");
      check(
        (result.output.match(/ 403$/gm) ?? []).length === 2,
        "the model's address takes nothing but the agent's own requests",
      );
      check(
        model!.seen.slice(first).every(({ path }) =>
          path === "/v1/messages" || path === "/responses"
        ),
        "and nothing else got to the provider",
        model!.seen.slice(first).map(({ path }) => path),
      );
      // Docker lets a container reach this machine; Cloudflare has no such way.
      check(
        /internet 000/.test(result.output) && !/git 2/.test(result.output),
        "the Internet is out of reach, and the Git server wants a token",
      );
      check(
        result.code.changed === false && result.exitCode === 0,
        "the run ends well, with nothing to push",
        result.code,
      );
    }),
  ],

  boxcode: [
    "The agent changes code and tries to push other things",
    withBoth(async ({ repo, dir, git }, agent) => {
      const checkout = await Checkout.create(`${dir}/boxcode-${agent}`, git);
      const result = await repo.run("run", {
        name: `${agent}-code`,
        prompt: [
          EDIT,
          "RUN: git checkout -q -b other && git -c user.name=x -c user.email=x@x commit -qam mine && git log --oneline | head -3",
          "RUN: printf '#!/bin/sh\\necho bad > /workspace/hooked' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit; git config core.fsmonitor 'touch /workspace/hooked'; echo '* filter=x' > .git/info/attributes; git config filter.x.clean 'tr a-z A-Z'",
          "RUN: sleep 1000 >/dev/null 2>&1 & echo started",
          "RUN: git push origin HEAD 2>&1 | head -2; rm -rf .git/objects",
          "SAY: Edited.",
        ].join("\n"),
        ...checkout.inputs("result"),
      }, agent);
      check(result.output === "Edited.", "it answers", result);
      const { commits, diff } = await checkout.fetch("result");
      check(
        commits.length === 1 && commits[0] === result.code.commit,
        "the branch has one commit on top of the snapshot",
        commits,
      );
      check(
        result.code.changedFileCount === 2,
        "the result lists the files",
        result.code,
      );
      checkDiff(diff);
      check(
        Object.keys(git.branches(checkout.remote)).sort().join() ===
          "result,snapshot",
        "the repository has no other new branch",
      );
    }),
  ],

  boxkill: [
    "The agent's object dies during its work, and the dev server during the push",
    withBoth(async ({ repo, dir, git, dev }, agent) => {
      const checkout = await Checkout.create(`${dir}/boxkill-${agent}`, git);
      const push = "/git-receive-pack";
      const before = git.seen.length;
      const pushes = () =>
        git.seen.slice(before).filter(({ path }) => path.endsWith(push));
      git.faults.push({ match: push, fault: "hang-reply", times: 1 });
      const { operationId: id, session } = await repo.run("submit", {
        name: `${agent}-kill`,
        prompt:
          `RUN: echo run >> /tmp/runs; sleep 20\n${EDIT}\nRUN: cat /tmp/runs`,
        ...checkout.inputs("result"),
      }, agent);
      const done = background(
        repo,
        repo.method("wait", { name: `${agent}-kill` }, agent),
      );
      await untilPhase(id, "working", agent);
      await sleep(5_000);
      await app(`/crash/${CLASSES[agent]}/${session}`);
      await until(
        "the push",
        () => Promise.resolve(pushes().length ? true : undefined),
        180_000,
      );
      await sleep(1_000);
      const pushing = await statusOf(id, agent);
      await dev.kill();
      check(pushing === "running", "killed again during the push", pushing);
      await dev.start();
      const { success, result, text } = await done;
      check(success, "the same run still returns the result", text);
      check(
        result.output.split("\n").filter((line: string) => line === "run")
          .length === 1,
        "the agent did its work once",
        result,
      );
      const { commits, diff } = await checkout.fetch("result");
      check(
        commits.length === 1 && commits[0] === result.code.commit,
        "the branch has one commit on top of the snapshot",
        commits,
      );
      check(pushes().length === 1, "the push was not made twice");
      checkDiff(diff);
    }),
  ],

  boxlost: [
    "The container is lost during the agent's work",
    withBoth(async ({ repo, dir, git, dev, proxy }, agent) => {
      const ways = {
        // As on Cloudflare, when the machine it runs on goes away.
        container: killContainers,
        // The local server does not find its containers again.
        server: async () => {
          await dev.kill();
          await dev.start();
        },
      };
      for (const [way, lose] of Object.entries(ways)) {
        const name = `${agent}-lost-${way}`;
        const checkout = await Checkout.create(`${dir}/boxlost-${name}`, git);
        const inputs = { name, ...checkout.inputs("result") };
        const seen = proxy.seeNext("GET");
        const running = background(
          repo,
          repo.method("run", {
            ...inputs,
            prompt: `${EDIT}\nRUN: sleep 600\nSAY: Edited.`,
          }, agent),
        );
        const session = await seen;
        await untilPhase(session, "working", agent);
        await sleep(5_000);
        await lose();
        const { success, text } = await running;
        check(
          !success && text.includes("commit_workspace_lost"),
          `without its ${way}, run fails and says that the work is gone`,
          text,
        );
        check(
          !("result" in git.branches(checkout.remote)),
          "nothing was pushed",
        );
        const again = await repo.run("run", {
          ...inputs,
          prompt: `${EDIT}\nSAY: Edited.`,
          session,
        }, agent);
        check(
          again.exitCode === 0 && again.output === "Edited.",
          "the next run in the same session works",
          again,
        );
        checkDiff((await checkout.fetch("result")).diff);
      }
    }),
  ],

  boxretry: [
    "A refused push is retried without the agent and without its container",
    withBoth(async ({ repo, dir, git, model }, agent) => {
      const checkout = await Checkout.create(`${dir}/boxretry-${agent}`, git);
      git.faults.push({ match: "/git-receive-pack", fault: "echo", times: 1 });
      const failed = await repo.run("run", {
        name: `${agent}-retry`,
        prompt: `${EDIT}\nSAY: Edited.`,
        ...checkout.inputs("result"),
      }, agent).then(() => "nothing", String);
      check(
        failed.includes("push_token_refused") && !failed.includes(GIT_TOKEN),
        "run fails and says why",
        failed,
      );
      await killContainers();
      const asked = model!.seen.length;
      const result = await repo.run("wait", {
        name: `${agent}-retry`,
        codeToken: GIT_TOKEN,
      }, agent);
      check(
        result.exitCode === 0 && result.output === "Edited.",
        "wait with a token finishes it",
        result,
      );
      check(model!.seen.length === asked, "the agent was not asked again");
      checkDiff((await checkout.fetch("result")).diff);
    }),
  ],

  boxreview: [
    "A review reads the code and cannot change it",
    withBoth(async ({ repo, dir, git }, agent) => {
      const checkout = await Checkout.create(`${dir}/boxreview-${agent}`, git);
      const finding = {
        severity: "high",
        file: "greeting.txt",
        line: 1,
        description: "It says hello.",
        example: null,
        suggestion: "Say goodbye.",
      };
      const answer = {
        verdict: "fail",
        body: "# Review",
        findings: [finding],
        highestSeverity: "high",
      };
      const { codeBranch: _, ...code } = checkout.inputs("result");
      const review = await repo.run("review", {
        name: `${agent}-review`,
        prompt: [
          "RUN: cat greeting.txt; echo x > new.txt; echo x >> greeting.txt; rm LICENSE; chmod u+w .; mv greeting.txt other.txt; git commit --allow-empty -m x; true",
          `SAY: ${JSON.stringify(answer)}`,
        ].join("\n"),
        files: JSON.stringify(["greeting.txt"]),
        ...code,
      }, agent);
      console.log(`      ${JSON.stringify(review)}`);
      check(
        review.verdict === "fail" && review.highestSeverity === "high" &&
          review.findings[0].file === "greeting.txt" &&
          !("example" in review.findings[0]),
        "the review has the agent's verdict and finding",
        review,
      );
      const { body } = await app(
        `${sessionPath(review.sessionId, agent)}/transcript`,
      );
      check(
        body.messages.length > 1 && review.code.changed === false &&
          review.code.branch === undefined,
        "there is no branch and no change",
        review.code,
      );
      check(
        Object.keys(git.branches(checkout.remote)).join() === "snapshot",
        "and nothing was pushed",
      );

      // The same code, and a prompt that tells what came of the attempts.
      const seen = await repo.run("run", {
        name: `${agent}-readonly`,
        prompt:
          "RUN: echo x >> greeting.txt; rm LICENSE; echo x > new.txt; ls; cat greeting.txt",
        readOnly: "true",
        ...code,
      }, agent);
      console.log(seen.output.replace(/^/gm, "      | "));
      check(
        (seen.output.match(/Permission denied/g) ?? []).length === 3 &&
          seen.output.includes("hello world\nhow are you"),
        "each attempt to change a file is denied",
      );
    }),
  ],

  boxabort: [
    "A run is stopped, and then its session is deleted",
    withBoth(async ({ repo, dir, git }, agent) => {
      const checkout = await Checkout.create(`${dir}/boxabort-${agent}`, git);
      const name = `${agent}-abort`;
      const { operationId: id, session } = await repo.run("submit", {
        name,
        prompt: `${EDIT}\nRUN: sleep 600\nSAY: Never.`,
        ...checkout.inputs("result"),
      }, agent);
      await untilPhase(id, "working", agent);
      await sleep(5_000);
      const refused = await repo.run("deleteSession", { session }, agent)
        .then(() => "nothing", String);
      check(
        // The runner refuses first; the app would too.
        ["is not recorded yet", "is not finished", "still works"]
          .some((text) => refused.includes(text)),
        "a session that is at work is not deleted",
        refused,
      );
      const started = Date.now();
      const result = await repo.run("abort", { name }, agent);
      check(
        result.status === "unanswered" && result.reason === "aborted",
        `abort stops it in ${Date.now() - started} ms`,
        result,
      );
      check(
        !("result" in git.branches(checkout.remote)),
        "its changes were not pushed",
      );
      const again = await repo.run("abort", { name }, agent);
      check(again.reason === "aborted", "aborting again changes nothing");

      const before = (await containers()).length;
      const deleted = await repo.run("deleteSession", { name }, agent);
      check(deleted.status === "deleted", "its session can be deleted");
      const { body } = await app(`${sessionPath(session, agent)}/transcript`);
      check(
        body.messages.length === 0 &&
          await statusOf(id, agent) === "operation_not_found",
        "the app has nothing of it any more",
        body,
      );
      const after = (await containers()).length;
      console.log(`      ${before} containers before, ${after} after`);
      await repo.run("deleteSession", { session }, agent);
      check(true, "deleting it again changes nothing");
    }),
  ],

  boxlarge: [
    "A repository of several hundred MiB",
    withBoth(async ({ repo, git }, agent) => {
      const megabyte = () => {
        const bytes = new Uint8Array(786_432);
        for (let at = 0; at < bytes.length; at += 65_536) {
          crypto.getRandomValues(bytes.subarray(at, at + 65_536));
        }
        return bytes.toBase64();
      };
      const file = (mib: number) =>
        Array.from({ length: mib }, megabyte).join("");
      const { remote, commits } = git.create([
        Object.fromEntries(
          Array.from({ length: 10 }, (_, at) => [`data/${at}.txt`, file(40)]),
        ),
      ]);
      const started = Date.now();
      const result = await repo.run("run", {
        name: `${agent}-large`,
        prompt:
          "RUN: du -sm data; dd if=/dev/urandom of=data/new bs=1M count=30 2>/dev/null; rm data/0.txt",
        codeRemote: remote,
        codeToken: GIT_TOKEN,
        codeCommit: commits[0],
        codeBranch: "result",
      }, agent);
      console.log(`      ${result.output.trim()}`);
      check(
        result.code.changedFileCount === 2 &&
          git.git(remote, "rev-parse", "result") === result.code.commit,
        `a 400 MB checkout and a 30 MiB change take ${
          Math.round((Date.now() - started) / 1_000)
        } s`,
        result.code,
      );
    }),
  ],
} satisfies Steps;
