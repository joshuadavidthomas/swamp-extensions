/** Checks of the image, with workers that the proof starts with Docker. */

import {
  check,
  containerLabel,
  describe,
  docker,
  EDIT,
  exec,
  exitCode,
  GIT_TOKEN,
  hasProcess,
  heading,
  HOST,
  IMAGE,
  logs,
  MODEL_KEY,
  must,
  note,
  platform,
  probeCommand,
  readPatch,
  readProbe,
  remote,
  repo,
  type Run,
  runWorkflow,
  seconds,
  secretsOnDisk,
  SERVE_VARIABLE,
  startServe,
  startWorker,
  state,
  step,
  swampJson,
  tokensOf,
  until,
  work,
  type Worker,
} from "./harness.ts";

export async function provePatch(source: string) {
  heading("One worker, one run");
  const worker = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5m",
    },
    // Cloudflare's standard-1.
    docker: ["--cpus", "0.5", "--memory", "4g"],
  });
  note(
    `docker run to idle worker: ${(worker.startupMs / 1000).toFixed(2)}s`,
  );

  const run = await runWorkflow(
    `${EDIT}; id -un; pwd; ${await probeCommand(tokensOf(worker))}; ` +
      "echo peak $(cat /sys/fs/cgroup/memory.peak)",
  );
  check(run.status === "succeeded", "the workflow succeeds", run.steps);
  for (const { name, status, duration } of run.steps) {
    note(`${name}: ${status} in ${duration}ms`);
  }
  const peak = state.model.outputs.at(-1)?.match(/^peak (\d+)$/m)?.[1];
  note(`peak memory: ${Math.round(Number(peak) / 2 ** 20)} MiB of 4096`);
  check(
    state.model.outputs.at(-1)?.includes("\nagent\n/workspace/repo\n") ?? false,
    "Codex ran the model's command in the checkout, as its own user",
    state.model.outputs.at(-1),
  );
  check(
    state.model.authorizations.at(-1) === `Bearer ${MODEL_KEY}`,
    "Codex sent the model key from the vault",
  );

  const patch = await readPatch(run);
  check(
    patch?.files.join() === "README.md,docs/NEW.md" &&
      patch.untrackedFiles.join() === "docs/NEW.md",
    "the patch is data on serve, with the changed and the new file",
    patch,
  );
  const apply = await exec("git", ["apply", "--index", "-"], {
    cwd: source,
    stdin: patch?.raw ?? "",
  });
  const readme = await Deno.readTextFile(`${source}/README.md`);
  const added = await Deno.readTextFile(`${source}/docs/NEW.md`)
    .catch(() => "");
  check(
    apply.code === 0 && readme.endsWith("Edited by the agent.\n") &&
      added === "A new file.\n",
    "the patch applies to the original repository",
    apply.stderr,
  );
  for (const line of patch?.raw.trimEnd().split("\n") ?? []) note(line);

  const probe = readProbe();
  check(
    probe !== undefined && describe(probe.found).length === 0,
    "the agent finds no token, key, or serve variable",
    probe ? describe(probe.found) : state.model.outputs.at(-1),
  );
  check(
    probe !== undefined &&
      ["init", "worker", "runner", "agent"].every((name) =>
        probe.readable[name]?.environment === false &&
        probe.readable[name]?.memory === false
      ),
    "the agent can inspect no other process",
    probe?.readable,
  );

  check(
    await exitCode(worker.id) === 0 &&
      (await logs(worker.id)).includes("reached max dispatches"),
    "the worker exits 0 by itself after the third step",
    await logs(worker.id),
  );
  const onDisk = await secretsOnDisk(worker.id, {
    ...tokensOf(worker),
    "git token": GIT_TOKEN,
    "model key": MODEL_KEY,
    "serve variable": SERVE_VARIABLE,
    // Shows that the search works.
    "the agent's edit": "Edited by the agent.",
  });
  check(
    onDisk.join() === "the agent's edit",
    "no secret is on the stopped container's disk",
    onDisk,
  );
}

export async function proveLifetime() {
  heading("Worker lifetime");
  const short = await startWorker({
    env: { SWAMP_WORKER_MAX_DISPATCHES: "2" },
  });
  const cut = await runWorkflow(EDIT);
  check(
    step(cut, "diff").status === "failed",
    "two dispatches are too few: the third step fails",
    cut.steps,
  );
  note(step(cut, "diff").error ?? "");
  check(await exitCode(short.id) === 0, "and the worker exits 0");

  const idle = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const long = await runWorkflow(`sleep 8; printf '\\0' > blob; pwd`, {
    checkout: "some/where",
  });
  check(
    long.status === "succeeded",
    "a step longer than the idle timeout is not interrupted",
    long.steps,
  );
  check(
    state.model.outputs.at(-1)?.includes("\n/workspace/some/where\n") ?? false,
    "a relative path starts at the worker's directory, /workspace",
    state.model.outputs.at(-1),
  );
  const binary = await readPatch(long);
  check(
    binary?.files.join() === "blob" && binary.raw.includes("Binary files"),
    "a binary file is named in the patch, but its content is lost",
    binary,
  );
  await exitCode(idle.id);

  const unused = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const early = await runWorkflow(EDIT, { version: "0.0.1" });
  check(
    step(early, "agent").status === "failed",
    "a Codex version that is not in the image is refused, not downloaded",
    early.steps,
  );
  note(step(early, "agent").error ?? "");
  const failed = performance.now();
  check(
    await exitCode(unused.id) === 0,
    "after a failed run the idle timeout ends the worker",
  );
  note(`exited ${seconds(failed)} later`);

  const reused = await startWorker({ token: unused.token }).then(
    () => "enrolled",
    (error) => String(error),
  );
  check(
    reused.includes("allowance exhausted"),
    "a second container cannot enroll with a used token",
    reused,
  );
}

/** Runs a fault while the agent is busy and reports how the run ends. */
async function duringAgent(
  worker: Worker,
  fault: () => Promise<unknown>,
): Promise<{ run: Run; after: string }> {
  // Codex hands a command back as unfinished after 30 seconds.
  const pending = runWorkflow(`sleep 25; ${EDIT}`);
  await until("the agent's command", () => hasProcess(worker.id, "sleep 25"));
  const started = performance.now();
  await fault();
  const run = await pending;
  return { run, after: seconds(started) };
}

export async function proveFaults() {
  heading("Faults during the agent step");
  for (
    const [name, fault] of [
      ["killed", (id: string) => docker("kill", id)],
      ["stopped with 10s of grace", (id: string) => docker("stop", id)],
      [
        "cut off from the network",
        (id: string) =>
          docker("network", "disconnect", "--force", "bridge", id),
      ],
    ] as const
  ) {
    const worker = await startWorker();
    const { run, after } = await duringAgent(worker, () => fault(worker.id));
    check(
      step(run, "agent").status === "failed" &&
        step(run, "diff").status === "skipped",
      `container ${name}: the run fails ${after} later`,
      run.steps,
    );
    note(step(run, "agent").error ?? "");
    await exec("docker", ["rm", "--force", worker.id]);
  }

  const refused = await startWorker();
  const failed = await runWorkflow("");
  check(
    step(failed, "agent").status === "succeeded" &&
      step(failed, "agent-succeeded").status === "failed",
    "model refuses: agent-runner's step succeeds, the assertion fails",
    failed.steps,
  );
  await docker("rm", "--force", refused.id);

  const worker = await startWorker();
  const { run, after } = await duringAgent(worker, async () => {
    const { results } = await swampJson([
      "workflow",
      "history",
      "search",
      ...remote(),
    ]);
    const active = results.find((run: { status: string }) =>
      run.status === "running"
    );
    await must("swamp", [
      "workflow",
      "cancel",
      "--run",
      active.runId,
      ...remote(),
    ], { cwd: repo });
  });
  check(
    run.status !== "succeeded",
    `run cancelled: it ends ${after} later as ${run.status}`,
    run.steps,
  );
  await until(
    "the agent to stop",
    async () => !await hasProcess(worker.id, "sleep 25"),
    10_000,
  ).then(
    () => check(true, "and the agent's processes are stopped"),
    () => check(false, "and the agent's processes are stopped"),
  );
  await docker("rm", "--force", worker.id);
}

export async function proveIsolation() {
  heading("Isolation");
  const plant = "printf '[core]\\n\\tfsmonitor = " +
    '"touch /tmp/ran-as-worker; false"\\n\' >> .git/config; ' + EDIT;
  const attack = `mv .git .git-old; cp -r .git-old .git; ${plant}`;
  // Git trusts the metadata because the worker owned `docs`.
  const swap = "mv .git .git-old; mv docs .git; cp -r .git-old/. .git; " +
    plant;
  const ranAsWorker = async (worker: Worker) =>
    (await exec("docker", [
      "exec",
      worker.id,
      "sh",
      "-c",
      "test -e /tmp/ran-as-worker",
    ])).code === 0;

  for (
    const [name, command] of [
      ["copied metadata", attack],
      ["metadata in a directory of the worker's", swap],
    ]
  ) {
    const isolated = await startWorker();
    const run = await runWorkflow(command);
    check(
      ["succeeded", "failed"].includes(step(run, "diff").status) &&
        !await ranAsWorker(isolated),
      `the diff step does not run a command planted through ${name}`,
      run.steps,
    );
    await docker("rm", "--force", isolated.id);
  }

  for (
    const [name, options] of [
      ["Docker's defaults", []],
      ["seccomp off", ["--security-opt", "seccomp=unconfined"]],
      ["seccomp and masked paths off", [
        "--security-opt",
        "seccomp=unconfined",
        "--security-opt",
        "systempaths=unconfined",
      ]],
    ] as const
  ) {
    const worker = await startWorker({ docker: [...options] });
    const run = await runWorkflow(EDIT, { sandbox: "workspace-write" });
    const patch = await readPatch(run);
    const works = patch?.files.length === 2;
    check(
      works === options.length > 0,
      `Codex's own sandbox with ${name}: ${works ? "works" : "cannot start"}`,
      state.model.outputs.at(-1),
    );
    if (!works) {
      note(state.model.outputs.at(-1)?.trim().split("\n").at(-1) ?? "");
    }
    await docker("rm", "--force", worker.id);
  }

  heading("For comparison: one user, tokens in the environment");
  const naive = await startWorker({ oneUser: true });
  const inputs = { checkout: "/home/swamp/repo" };
  await runWorkflow(await probeCommand(tokensOf(naive)), inputs);
  const exposed = readProbe();
  check(
    (exposed?.found["worker token"].length ?? 0) > 0 &&
      (exposed?.found["model key"].length ?? 0) > 0,
    "the probe finds the tokens and the model key",
    exposed,
  );
  for (const line of describe(exposed?.found ?? {})) note(line);
  check(
    exposed?.found["serve variable"].length === 0,
    "an empty dispatch allow-list keeps serve's environment away",
  );
  await runWorkflow(attack, { checkout: "/home/swamp/second" });
  check(
    await ranAsWorker(naive),
    "a command planted in git metadata runs as the worker",
  );
  await docker("rm", "--force", naive.id);

  await state.serve.stop();
  state.serve = await startServe({ shipEnvironment: true });
  const shipped = await startWorker({ oneUser: true });
  await runWorkflow(await probeCommand(tokensOf(shipped)), inputs);
  const leaked = readProbe()?.found["serve variable"] ?? [];
  check(
    leaked.length > 0,
    "without the allow-list, serve's environment reaches the agent",
  );
  note(leaked.join(", "));
  await docker("rm", "--force", shipped.id);
}

const CLOUDFLARE_CAPS = [
  "--inh-caps=+all",
  "--ambient-caps=+all",
  "--securebits=+no_setuid_fixup",
];

interface ProcessCapabilities {
  user: string;
  pid: string;
  caps: string[];
  command: string;
}

async function processCapabilities(
  id: string,
): Promise<ProcessCapabilities[]> {
  const script = `
swamp_uid=$(id -u swamp)
agent_uid=$(id -u agent)
for p in /proc/[0-9]*; do
  s=$p/status
  [ -r "$s" ] || continue
  # The effective user: root helpers such as sudo and run-as-agent keep caps.
  # The agent never becomes root, so its real user counts too.
  ids=$(sed -n 's/^Uid:[[:space:]]*//p' "$s")
  uid=$(echo "$ids" | cut -f2)
  [ "$(echo "$ids" | cut -f1)" = "$agent_uid" ] && uid=$agent_uid
  case "$uid" in
    "$swamp_uid") user=swamp ;;
    "$agent_uid") user=agent ;;
    *) continue ;;
  esac
  printf '%s\\t%s' "$user" "\${p#/proc/}"
  for cap in CapInh CapPrm CapEff CapAmb; do
    printf '\\t%s' "$(sed -n "s/^$cap:[[:space:]]*//p" "$s")"
  done
  printf '\\t%s\\n' "$(tr '\\0' ' ' < "$p/cmdline")"
done
`;
  const { code, stdout, stderr } = await exec("docker", [
    "exec",
    "--user",
    "0",
    id,
    "sh",
    "-c",
    script,
  ]);
  if (code !== 0) throw new Error(stderr || stdout);
  return stdout.split("\n").filter(Boolean).map((line) => {
    const [user, pid, ...rest] = line.split("\t");
    return {
      user,
      pid,
      caps: rest.slice(0, 4),
      command: rest.slice(4).join("\t"),
    };
  });
}

const zeroCaps = ({ caps }: ProcessCapabilities) =>
  caps.length === 4 && caps.every((value) => /^0+$/.test(value));

const describeCapabilities = (processes: ProcessCapabilities[]) =>
  processes.map(({ user, pid, caps, command }) =>
    `${user} ${pid} ${caps.join(" ")} ${command}`
  );

async function capabilityToken(): Promise<string> {
  const { token } = await swampJson([
    "worker",
    "token",
    "create",
    `proof-cap-${crypto.randomUUID().slice(0, 8)}`,
    "--duration",
    "1h",
    "--max-enrollments",
    "1",
    ...remote(),
  ]);
  return token;
}

async function runEntrypoint(
  env: Record<string, string>,
  options: string[] = [],
  command: string[] = [],
): Promise<{ code: number; output: string }> {
  const result = await exec("docker", [
    "run",
    "--rm",
    "--label",
    containerLabel,
    ...platform,
    ...options,
    ...Object.keys(env).flatMap((name) => ["--env", name]),
    IMAGE,
    ...command,
  ], { env });
  return { code: result.code, output: result.stdout + result.stderr };
}

export async function proveCapabilities() {
  heading("Cloudflare's capabilities");

  const cli = await exec("docker", [
    "run",
    "--rm",
    "--label",
    containerLabel,
    ...platform,
    "--privileged",
    "--entrypoint",
    "setpriv",
    IMAGE,
    ...CLOUDFLARE_CAPS,
    "--",
    "/tini",
    "-s",
    "--",
    "bash",
    "-c",
    `set -u
mkdir -p /tmp/agent-dir
printf 'hello\\n' > /tmp/agent-dir/file.txt
for cli in claude codex; do
  setpriv --reuid swamp --regid swamp --init-groups --inh-caps=-all --ambient-caps=-all sudo -n /usr/local/libexec/run-as-agent $$ "$cli" danger-full-access 1 /tmp/agent-dir --version || exit 1
done`,
  ]);
  check(
    cli.code === 0 &&
      cli.stdout.includes(state.claudeVersion) &&
      cli.stdout.includes(state.codexVersion),
    "a short run-as-agent command runs Claude and Codex under Cloudflare's capabilities",
    cli.stdout + cli.stderr,
  );

  const simulated = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "60s",
    },
    docker: ["--rm", "--privileged", "--entrypoint", "setpriv"],
    command: [
      ...CLOUDFLARE_CAPS,
      "--",
      "/tini",
      "-s",
      "--",
      "worker-entrypoint",
    ],
  });

  const pending = runWorkflow(`sleep 10; ${EDIT}`);
  await until(
    "the simulated agent's command",
    () => hasProcess(simulated.id, "sleep 10"),
  );
  const processes = await processCapabilities(simulated.id);
  const workers = processes.filter(({ user }) => user === "swamp");
  const agents = processes.filter(({ user }) => user === "agent");
  check(
    workers.length > 0 && workers.every(zeroCaps),
    "with Cloudflare's capabilities simulated, the worker's processes have no capabilities",
    describeCapabilities(processes),
  );
  check(
    agents.length > 0 && agents.every(zeroCaps),
    "with Cloudflare's capabilities simulated, the agent's processes have no capabilities",
    describeCapabilities(processes),
  );

  const workerCheck = await exec("docker", [
    "exec",
    "--user",
    "swamp",
    simulated.id,
    "/usr/local/libexec/check-isolation",
    "swamp",
  ]);
  check(
    workerCheck.code === 0,
    "check-isolation passes for the worker user under Cloudflare's capabilities",
    workerCheck.stdout + workerCheck.stderr,
  );

  const agentCheck = await exec("docker", [
    "exec",
    "--user",
    "swamp",
    simulated.id,
    "sudo",
    "-n",
    "/usr/local/libexec/run-as-agent",
    "--check",
  ]);
  check(
    agentCheck.code === 0,
    "check-isolation passes for the agent user under Cloudflare's capabilities",
    agentCheck.stdout + agentCheck.stderr,
  );

  const read = await exec("docker", [
    "exec",
    "--user",
    "agent",
    simulated.id,
    "sh",
    "-c",
    "if cat /etc/shadow > /dev/null 2>&1 || cat /proc/1/environ > /dev/null 2>&1; then echo readable; else echo unreadable; fi",
  ]);
  check(
    read.code === 0 && read.stdout.trim() === "unreadable",
    "under Cloudflare's capabilities the agent cannot read /etc/shadow or the worker's environment",
    read.stdout + read.stderr,
  );

  const run = await pending;
  check(
    run.status === "succeeded",
    "a full agent workflow works under Cloudflare's capabilities",
    run.steps,
  );
  await exec("docker", ["rm", "--force", simulated.id]);

  const oldBin = `${work}/old-way-bin`;
  await Deno.mkdir(oldBin, { recursive: true });
  await Deno.writeTextFile(
    `${oldBin}/setpriv`,
    `#!/bin/bash
args=()
for arg in "$@"; do
  case $arg in
    --inh-caps=-all|--ambient-caps=-all) ;;
    *) args+=("$arg") ;;
  esac
done
exec /usr/bin/setpriv "\${args[@]}"
`,
    { mode: 0o755 },
  );

  const serveEnv = (token: string) => ({
    SWAMP_ORCHESTRATOR_URL: `ws://${HOST}:${state.serve.port}`,
    SWAMP_WORKER_LABELS: "pool=agents",
    SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    SWAMP_WORKER_TOKEN: token,
    SWAMP_SERVER_TOKEN: state.workerServerToken,
  });
  const old = await runEntrypoint(
    serveEnv(await capabilityToken()),
    [
      "--privileged",
      "--entrypoint",
      "setpriv",
      "--volume",
      `${oldBin}:/proof/old-way-bin:ro`,
      "--env",
      "PATH=/proof/old-way-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ],
    [...CLOUDFLARE_CAPS, "--", "/tini", "-s", "--", "worker-entrypoint"],
  );
  check(
    old.code === 101 && !old.output.includes("Enrolled as"),
    "when the plain user change leaves capabilities, the entrypoint exits 101 and the worker never connects",
    old.output,
  );

  const blocked = await runEntrypoint(
    serveEnv(await capabilityToken()),
    ["--security-opt", "no-new-privileges"],
  );
  check(
    blocked.code === 101 && !blocked.output.includes("Enrolled as"),
    "when no-new-privileges stops sudo, the entrypoint exits 101 and the worker never connects",
    blocked.output,
  );
}

export async function proveTimeLimit() {
  heading("An agent that cannot reach its model");
  await state.serve.stop();
  state.serve = await startServe({
    extra: ["--max-run-duration", "45s"],
  });
  const worker = await startWorker({
    env: {
      SWAMP_WORKER_MAX_DISPATCHES: "3",
      SWAMP_WORKER_IDLE_TIMEOUT: "5s",
    },
  });
  const started = performance.now();
  // Codex waits for its network to come back, for longer than this proof can.
  const run = await runWorkflow(EDIT, {
    modelBaseUrl: "http://127.0.0.1:9/v1",
  });
  check(
    run.status !== "succeeded" && performance.now() - started > 40_000,
    `serve's --max-run-duration ends the run after ${seconds(started)} as ` +
      run.status,
    run.steps,
  );
  note(step(run, "agent").error ?? "");
  check(
    await exitCode(worker.id) === 0,
    "and the idle timeout then ends the worker",
  );
}
