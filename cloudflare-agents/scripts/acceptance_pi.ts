// SPDX-License-Identifier: MIT
/** Acceptance steps with Pi and a real model. @module */
import {
  app,
  APP_PORT,
  check,
  checkDiff,
  checkOneAnswer,
  Checkout,
  CODE_TASK,
  GIT_TOKEN,
  killTree,
  LONG_PROMPT,
  sessionPath,
  sleep,
  statusOf,
  type Steps,
  TOKEN,
  until,
  untilPhase,
} from "./acceptance_support.ts";

/** The status line of a WebSocket upgrade, which `fetch` cannot send. */
async function upgrade(token: string): Promise<string> {
  using connection = await Deno.connect({
    hostname: "127.0.0.1",
    port: APP_PORT,
  });
  const lines = [
    "GET /v3/agents/pi-agent/acceptance HTTP/1.1",
    `Host: 127.0.0.1:${APP_PORT}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...(token ? [`Authorization: Bearer ${token}`] : []),
  ];
  await connection.write(
    new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n"),
  );
  const buffer = new Uint8Array(4_096);
  const size = await connection.read(buffer) ?? 0;
  return new TextDecoder().decode(buffer.subarray(0, size)).split("\r\n")[0];
}

export const piSteps = {
  auth: ["Wrong and missing tokens get 401", async () => {
    for (const [name, token] of [["missing", ""], ["wrong", "x".repeat(72)]]) {
      for (const path of ["/v3/info", "/v3/agents/pi-agent/s/transcript"]) {
        const { status, body } = await app(path, token);
        check(status === 401, `${name} token on GET ${path}: 401`, body);
      }
      const line = await upgrade(token);
      check(line.includes(" 401 "), `${name} token on an upgrade: 401`, line);
    }
    const line = await upgrade(TOKEN);
    check(!line.includes(" 401 "), `the right token passes: ${line}`);
  }],

  run: ["run returns the answer", async ({ repo }) => {
    const result = await repo.run("run", {
      name: "sum",
      prompt: "What is 17*23? Reply with the number only.",
    });
    console.log(`      ${JSON.stringify(result)}`);
    check(result.output.trim() === "391", "the answer is right", result);
    check(result.exitCode === 0, "exitCode is 0");
    check(result.usage?.outputTokens > 0, "usage is reported", result.usage);
  }],

  kill: [
    "kill -9 after the app accepted the prompt",
    async ({ repo, proxy }) => {
      const polled = proxy.holdNext("GET");
      const child = repo.spawn(
        repo.method("run", { name: "killed", prompt: LONG_PROMPT }),
      );
      const id = await polled;
      const status = await statusOf(id);
      await killTree(child);
      check(status === "running", "the model had not answered yet", status);
      const record = await repo.stored("operation-killed");
      console.log(`      Swamp's own record: ${record?.status ?? "lost"}`);

      const result = await repo.run("wait", { name: "killed" });
      check(
        result.exitCode === 0 && /hundred/i.test(result.output),
        "wait in a new process returns the result",
        result,
      );
      check(result.operationId === id, "it is the same operation");
      await checkOneAnswer(id);
    },
  ],

  unsent: [
    "kill -9 between recording and sending",
    async ({ repo, proxy }) => {
      const posted = proxy.holdNext("POST");
      const prompt = { name: "unsent", prompt: "Reply with: pear" };
      const child = repo.spawn(repo.method("run", prompt));
      const id = await posted;
      await killTree(child);
      const status = await statusOf(id);
      check(status === "operation_not_found", "the app never got it", status);
      const record = await repo.stored("operation-unsent");
      console.log(`      Swamp's own record: ${record?.status ?? "lost"}`);

      const result =
        await (record
          ? repo.run("wait", { name: "unsent" })
          : repo.run("run", prompt));
      check(/pear/i.test(result.output), "a new process finishes it", result);
      check(result.operationId === id, "it is the same operation");
      await checkOneAnswer(id);
    },
  ],

  restart: [
    "The dev server dies while Swamp waits",
    async ({ repo, dev, proxy }) => {
      const polled = proxy.seeNext("GET");
      const child = repo.spawn(
        repo.method("run", { name: "restart", prompt: LONG_PROMPT }),
      );
      const done = child.output();
      const id = await polled;
      const status = await statusOf(id);
      await dev.kill();
      check(
        status === "running",
        "it was running when the server died",
        status,
      );
      await sleep(3_000);
      await dev.start();
      const { success, stdout } = await done;
      const { dataArtifacts } = JSON.parse(new TextDecoder().decode(stdout));
      const result = dataArtifacts.at(-1).attributes;
      check(
        success && /hundred/i.test(result.output),
        "the same run still returns the result",
        result,
      );
      await checkOneAnswer(id);
    },
  ],

  alarm: [
    "The dev server dies and nobody asks for the result",
    async ({ repo, dev }) => {
      const { operationId: id } = await repo.run("submit", {
        name: "alarm",
        prompt: LONG_PROMPT,
      });
      const status = await statusOf(id);
      await dev.kill();
      check(
        status === "running",
        "it was running when the server died",
        status,
      );
      await dev.start();
      // The object's own alarm must restart the run: send it nothing.
      await sleep(75_000);
      const after = await statusOf(id);
      check(after === "done", "it finished without any request", after);
      const result = await repo.run("wait", { name: "alarm" });
      check(result.exitCode === 0, "wait collects it");
      await checkOneAnswer(id);
    },
  ],

  code: [
    "The agent changes uncommitted work, and its changes come back",
    async ({ repo, dir, git }) => {
      const checkout = await Checkout.create(`${dir}/code`, git);
      const result = await repo.run("run", {
        name: "code",
        prompt: CODE_TASK,
        ...checkout.inputs("result"),
      });
      console.log(`      ${JSON.stringify(result.output)}`);
      console.log(`      ${JSON.stringify(result.code)}`);
      check(result.exitCode === 0 && result.output !== "", "it has an answer");
      check(
        result.code.changed && result.code.changedFileCount === 2,
        "the result lists two changed files",
        result.code,
      );
      const { commits, diff } = await checkout.fetch("result");
      check(
        commits.length === 1 && commits[0] === result.code.commit,
        "the branch has one commit on top of the snapshot",
        commits,
      );
      checkDiff(diff);
      await checkOneAnswer(result.operationId);
    },
  ],

  codekill: [
    "The dev server dies during the agent's work and during the push",
    async ({ repo, dir, git, dev, proxy }) => {
      const checkout = await Checkout.create(`${dir}/codekill`, git);
      // Git takes the push, and the app never hears of it.
      const push = "/git-receive-pack";
      const before = git.seen.length;
      const pushes = () =>
        git.seen.slice(before).filter(({ path }) => path.endsWith(push));
      git.faults.push({ match: push, fault: "hang-reply", times: 1 });
      const polled = proxy.seeNext("GET");
      const child = repo.spawn(repo.method("run", {
        name: "codekill",
        prompt: CODE_TASK,
        ...checkout.inputs("result"),
      }));
      const done = child.output();
      const id = await polled;
      await untilPhase(id, "working");
      await sleep(500);
      const working = await statusOf(id);
      await dev.kill();
      check(working === "running", "killed during the agent's work", working);
      await dev.start();

      await until(
        "the push",
        () => Promise.resolve(pushes().length ? true : undefined),
        180_000,
      );
      await sleep(1_000);
      const taken = (await checkout.fetch("result")).commits;
      check(taken.length === 1, "Git has taken the push", taken);
      const pushing = await statusOf(id);
      await dev.kill();
      check(pushing === "running", "killed during the push", pushing);
      await dev.start();

      const { success, stdout, stderr } = await done;
      const text = new TextDecoder().decode(success ? stdout : stderr);
      check(success, "the same run still returns the result", text);
      const result = JSON.parse(text).dataArtifacts.at(-1).attributes;
      const { commits, diff } = await checkout.fetch("result");
      check(
        commits.length === 1 && commits[0] === result.code.commit,
        "the branch has one commit on top of the snapshot",
        commits,
      );
      check(pushes().length === 1, "the push was not made twice");
      checkDiff(diff);
      await checkOneAnswer(id);
    },
  ],

  coderetry: [
    "A refused push is retried without the agent, then a follow-up runs",
    async ({ repo, dir, git }) => {
      const checkout = await Checkout.create(`${dir}/coderetry`, git);
      const match = "service=git-receive-pack";
      git.faults.push({ match, fault: "echo", times: 1 });
      const inputs = { name: "coderetry", prompt: CODE_TASK };
      const failed = await repo.run("run", {
        ...inputs,
        ...checkout.inputs("result"),
      }).then(() => "nothing", (error) => String(error));
      check(
        failed.includes("push_token_refused"),
        "run fails and says why",
        failed,
      );
      const stored = await repo.stored("run-coderetry");
      check(stored.output !== "", "the answer is recorded", stored);
      const { body: before } = await app(
        `${sessionPath(stored.sessionId)}/transcript`,
      );

      const result = await repo.run("wait", {
        name: "coderetry",
        codeToken: GIT_TOKEN,
      });
      check(result.exitCode === 0, "wait with a token finishes it", result);
      const { body: after } = await app(
        `${sessionPath(stored.sessionId)}/transcript`,
      );
      check(
        after.messages.length === before.messages.length,
        "the agent was not asked again",
      );
      checkDiff((await checkout.fetch("result")).diff);

      const next = await repo.run("run", {
        name: "followup",
        prompt:
          "Now delete the file you created before, and change nothing else.",
        session: result.sessionId,
        ...checkout.inputs("result"),
        codeCommit: result.code.commit,
      });
      const [file, ...others] = next.code.changedFiles;
      check(
        others.length === 0 && file.path === "notes/done.md" &&
          file.change === "deleted",
        "a follow-up in the same session knows what came before",
        next.code,
      );
      check(
        (await checkout.fetch("result")).commits.length === 2,
        "its commit is on top of the first one",
      );
    },
  ],
} satisfies Steps;
