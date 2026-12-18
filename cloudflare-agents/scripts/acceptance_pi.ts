// SPDX-License-Identifier: MIT
/** Acceptance steps with Pi and its scripted model. @module */
import {
  app,
  APP_PORT,
  check,
  checkDiff,
  checkOneAnswer,
  Checkout,
  CODE_TASK,
  dockerContainers,
  killTree,
  LONG_PROMPT,
  sessionPath,
  sleep,
  statusOf,
  type Steps,
  TOKEN,
  toolResults,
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
    async ({ repo, dir, artifacts }) => {
      const checkout = await Checkout.create(`${dir}/code`, artifacts);
      const result = await repo.run("run", {
        name: "code",
        prompt: CODE_TASK,
        ...checkout.inputs("result"),
      });
      console.log(`      ${JSON.stringify(result.output)}`);
      console.log(`      ${JSON.stringify(result.code)}`);
      check(result.exitCode === 0 && result.output !== "", "it has an answer");
      check(
        result.code.repo === checkout.repo,
        "the result names the repo",
        result.code,
      );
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
    "The dev server dies during the agent's work and the run still finishes",
    async ({ repo, dir, artifacts, dev, proxy }) => {
      const checkout = await Checkout.create(`${dir}/codekill`, artifacts);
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
      checkDiff(diff);
      await checkOneAnswer(id);
    },
  ],

  followup: [
    "A follow-up in the same session knows what came before",
    async ({ repo, dir, artifacts }) => {
      const checkout = await Checkout.create(`${dir}/followup`, artifacts);
      const first = await repo.run("run", {
        name: "followup-start",
        prompt: CODE_TASK,
        ...checkout.inputs("result"),
      });
      check(first.exitCode === 0, "the first run has an answer", first);
      checkDiff((await checkout.fetch("result")).diff);

      const next = await repo.run("run", {
        name: "followup",
        prompt:
          "Now delete the file you created before, and change nothing else.",
        session: first.sessionId,
        ...checkout.inputs("result"),
        codeCommit: first.code.commit,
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
      const { body: after } = await app(
        `${sessionPath(first.sessionId)}/transcript`,
      );
      check(
        after.messages.filter(({ role }: { role: string }) => role === "user")
          .length === 2,
        "the session has two prompts",
      );
    },
  ],

  ladder: [
    "Commands on codemode and the worker shell start no container",
    async ({ repo, dir, artifacts }) => {
      const checkout = await Checkout.create(`${dir}/ladder`, artifacts);
      const before = await dockerContainers("acceptance-agents-PiAgent");
      const result = await repo.run("run", {
        name: "ladder",
        prompt: "Exercise the lightweight backends.",
        ...checkout.inputs("result"),
      });
      const after = await dockerContainers("acceptance-agents-PiAgent");
      const started = [...after].filter((id) => !before.has(id));
      check(
        started.length === 0,
        "no container started during the run",
        started,
      );
      check(
        result.exitCode === 0 && result.output === "Finished.",
        "the run finished",
        result,
      );
      check(
        result.code?.changed && result.code.changedFileCount === 2 &&
          result.code.changedFiles.some(({ path }: { path: string }) =>
            path === "codemode.txt"
          ) &&
          result.code.changedFiles.some(({ path }: { path: string }) =>
            path === "worker-shell.txt"
          ),
        "the run changed the two files it wrote",
        result.code,
      );
      const results = await toolResults(result.operationId);
      check(results.length === 2, "two exec calls ran", results);
      check(
        results[0].includes('"backend":"codemode"') &&
          results[0].includes('"result":42') &&
          !results[0].includes('"error"'),
        "the JavaScript ran on codemode",
        results[0],
      );
      check(
        results[1].includes('"backend":"worker-shell"') &&
          results[1].includes("hello world") &&
          results[1].includes('"exitCode":0'),
        "the shell command ran on worker-shell",
        results[1],
      );
      check(
        !results.join("\n").includes('"backend":"container-shell"'),
        "neither call used the container",
        results,
      );
      const { commits } = await checkout.fetch("result");
      check(commits.length === 1, "the branch has one commit", commits);
      const codemode = checkout.show("result", "codemode.txt");
      check(
        codemode === "from codemode",
        "the codemode file is in the pushed commit",
        codemode,
      );
      const shell = checkout.show("result", "worker-shell.txt");
      check(
        shell === "from worker shell",
        "the worker-shell file is in the pushed commit",
        shell,
      );
    },
  ],

  container: [
    "A command runs in the container and its file is pushed",
    async ({ repo, dir, artifacts }) => {
      const checkout = await Checkout.create(`${dir}/container`, artifacts);
      const before = await dockerContainers("acceptance-agents-PiAgent");
      const result = await repo.run("run", {
        name: "container",
        prompt: "Run a command in the container.",
        ...checkout.inputs("result"),
      }, "agent");
      const after = await dockerContainers("acceptance-agents-PiAgent");
      console.log(
        `      containers started: ${
          [...after].filter((id) => !before.has(id)).length
        }`,
      );
      check(
        result.exitCode === 0 && result.output === "Finished.",
        "the run finished",
        result,
      );
      const results = await toolResults(result.operationId);
      check(results.length === 2, "two container exec calls ran", results);
      check(
        results[0].includes('"backend":"container-shell"') &&
          results[0].includes("hello world") &&
          results[0].includes('"exitCode":0'),
        "the container saw the cloned repository's file",
        results[0],
      );
      check(
        results[1].includes('"backend":"container-shell"') &&
          results[1].includes("from container") &&
          results[1].includes('"exitCode":0'),
        "the container wrote and read its file",
        results[1],
      );
      check(
        result.code?.changed && result.code.changedFileCount === 1 &&
          result.code.changedFiles[0]?.path === "container-note.txt",
        "the result names the file the container wrote",
        result.code,
      );
      const { commits } = await checkout.fetch("result");
      check(
        commits.length === 1 && commits[0] === result.code.commit,
        "the branch has one commit on top of the snapshot",
        commits,
      );
      const note = checkout.show("result", "container-note.txt");
      check(
        note === "from container",
        "the file the container wrote is in the pushed commit",
        note,
      );
    },
  ],

  readonly: [
    "A read-only run has no exec tool",
    async ({ repo, dir, artifacts }) => {
      const checkout = await Checkout.create(`${dir}/readonly`, artifacts);
      const result = await repo.run("run", {
        name: "readonly",
        prompt: "Inspect the repository without changing it.",
        readOnly: "true",
        codeRepo: checkout.repo,
        codeCommit: checkout.commit,
      });
      check(
        result.exitCode === 0 && result.output === "TOOLS:find,grep,ls,read",
        "the model only saw the read tools, with no exec",
        result,
      );
      check(
        result.code?.changed === false && result.code.branch === undefined,
        "nothing changed and no branch was pushed",
        result.code,
      );
      const results = await toolResults(result.operationId);
      check(
        results.length === 1 && results[0].includes("hello world"),
        "the read tool read the repository's file",
        results,
      );
      check(
        !Object.keys(await checkout.branches()).includes("result"),
        "the remote has no result branch",
        await checkout.branches(),
      );
    },
  ],
} satisfies Steps;
