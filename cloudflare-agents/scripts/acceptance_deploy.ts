// SPDX-License-Identifier: MIT
/**
 * Acceptance of the deployment behavior. The extension is installed from its
 * real package, and the real Wrangler builds and uploads the app to an account
 * that is kept in memory. The address it gets is the app in `wrangler dev`.
 *
 * With containers, the real Docker builds their image, and a stand-in for
 * `docker` hands it to a registry that is kept in memory too.
 *
 * @module
 */
import { imageRepositories } from "../extensions/behaviors/_lib/app_files.ts";
import {
  ANTHROPIC_KEY,
  app,
  check,
  type Json,
  killTree,
  OPENAI_KEY,
  PROXY,
  Repo,
  ROOT,
  type Steps,
  TOKEN,
} from "./acceptance_support.ts";
import {
  ACCOUNT_ID,
  API_TOKEN,
  FakeCloudflare,
  FakeImageRegistry,
} from "./cloudflare_api.ts";
import { FakeRegistry } from "./registry.ts";

const TYPE = "@josh/cloudflare-agents";
const WORKER = "acceptance-agents";
const UPLOAD = `/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER}`;
/** The Worker with containers, and the behavior that deploys it. */
const BOXES = "acceptance-containers";

const secret = (name: string) => `\${{ vault.get("default", "${name}") }}`;

/** The live version's binding of a name, as Cloudflare has it. */
function bindingOf(cloudflare: FakeCloudflare, worker: string, name: string) {
  const { metadata } = cloudflare.workers.get(worker)!.versions.at(-1)!;
  return metadata.bindings.find((binding) => binding.name === name);
}

/** Remove the images that the step built and tagged on this machine. */
async function removeLocalImages(host: string): Promise<void> {
  const { stdout } = await new Deno.Command("docker", {
    args: ["images", "--format", "{{.Repository}}:{{.Tag}}"],
  }).output();
  const ours = new TextDecoder().decode(stdout).split("\n").filter((image) =>
    image.startsWith(`${host}/`) || image.startsWith(`${BOXES}-`)
  );
  if (!ours.length) return;
  await new Deno.Command("docker", { args: ["rmi", ...ours] }).output();
}

/** Deploy, check, change, and delete an app with both agents' containers. */
async function withContainers(
  repo: Repo,
  noDocker: Repo,
  cloudflare: FakeCloudflare,
  images: FakeImageRegistry,
): Promise<void> {
  const failure = (repo: Repo, name: string, inputs = {}) =>
    repo.run(name, inputs, "boxes").then(() => "nothing", String);
  await repo.swamp(["vault", "put", "default", "CONTAINERS"], "claude,codex");
  await repo.swamp(["vault", "put", "default", "ANTHROPIC"], ANTHROPIC_KEY);
  await repo.swamp(["vault", "put", "default", "OPENAI"], OPENAI_KEY);
  await repo.swamp([
    ...["behavior", "create", `${TYPE}/deployment`, "boxes"],
    ...["--global-arg", `workerName=${BOXES}`],
    ...["--global-arg", `accountId=${ACCOUNT_ID}`],
    ...["--global-arg", `apiToken=${secret("CLOUDFLARE")}`],
    ...["--global-arg", `agentToken=${secret("AGENT_TOKEN")}`],
    ...["--global-arg", `url=${PROXY}`],
    ...["--global-arg", `containers=${secret("CONTAINERS")}`],
    ...["--global-arg", `anthropicApiKey=${secret("ANTHROPIC")}`],
    ...["--global-arg", `openaiApiKey=${secret("OPENAI")}`],
  ]);

  const seen = cloudflare.seen.length;
  const refused = await failure(noDocker, "deploy");
  check(
    refused.includes("need Docker") && cloudflare.seen.length === seen,
    "without Docker, deploy says so and asks Cloudflare nothing",
    refused,
  );

  const first = await repo.run("deploy", {}, "boxes");
  console.log(`      ${JSON.stringify(first)}`);
  const names = [...cloudflare.applications.values()].map(({ name }) => name);
  check(
    first.ready && first.containers.length === 2 &&
      JSON.stringify(names.toSorted()) ===
        JSON.stringify([`${BOXES}-claude`, `${BOXES}-codex`]),
    "deploy makes a container application for each agent",
    { first, names },
  );
  const keys = [
    ["ANTHROPIC_API_KEY", ANTHROPIC_KEY],
    ["OPENAI_API_KEY", OPENAI_KEY],
  ];
  check(
    keys.every(([name, value]) => {
      const binding = bindingOf(cloudflare, BOXES, name);
      return binding?.type === "secret_text" && binding.text === value;
    }) &&
      bindingOf(cloudflare, BOXES, "CONTAINER_PROVIDERS")?.text ===
        "claude,codex",
    "the keys went up as secrets, and the agents as a variable",
  );
  const [repository] = imageRepositories(BOXES);
  check(
    images.tags(repository).length === 1,
    "their one image went to the registry",
    [...images.repositories.keys()],
  );

  await repo.run("deploy", {}, "boxes");
  const stored = images.repositories.get(`${ACCOUNT_ID}/${repository}`)!;
  check(stored.size === 1, "an image that did not change is not pushed again");
  // As a deploy from another machine would leave it: one image, two tags.
  stored.set("wrangler-other", [...stored.values()][0]);
  const status: Json = await repo.run("status", {}, "boxes");
  check(
    status.ready && status.containers.length === 2,
    "status reports the containers",
    status,
  );

  await repo.swamp(["vault", "put", "default", "CONTAINERS"], "claude");
  const dropping = await failure(repo, "deploy");
  check(
    dropping.includes("would turn off") && cloudflare.applications.size === 2,
    "deploy does not turn off Codex unless told",
    dropping,
  );
  // As `wrangler secret put` would leave one of somebody's own.
  cloudflare.workers.get(BOXES)!.versions.at(-1)!.metadata.bindings.push({
    type: "secret_text",
    name: "THEIR_OWN",
    text: "theirs",
  });
  const dropped = await repo.run(
    "deploy",
    { dropContainers: "true" },
    "boxes",
  );
  const codex = bindingOf(cloudflare, BOXES, "CodexAgent");
  check(
    dropped.containers.length === 1 && cloudflare.applications.size === 1 &&
      codex?.type === "durable_object_namespace",
    "when told, it deletes Codex's container and keeps its conversations",
    dropped,
  );
  const secretsLeft = cloudflare.workers.get(BOXES)!.versions.at(-1)!.metadata
    .bindings.filter(({ type }) => type === "secret_text")
    .map(({ name }) => name).toSorted();
  check(
    JSON.stringify(dropped.removedSecrets) ===
        JSON.stringify(["OPENAI_API_KEY"]) &&
      JSON.stringify(secretsLeft) ===
        JSON.stringify(["AGENT_TOKEN", "ANTHROPIC_API_KEY", "THEIR_OWN"]),
    "Codex's key is removed from the Worker, and no other secret",
    { removed: dropped.removedSecrets, secretsLeft },
  );

  const gone = await repo.run(
    "delete",
    { deleteConversations: "true" },
    "boxes",
  );
  const left = imageRepositories(BOXES).flatMap((each) => images.tags(each));
  check(
    gone.status === "deleted" && !cloudflare.workers.has(BOXES) &&
      cloudflare.applications.size === 0 && left.length === 0,
    "delete removes the Worker, its containers, and every tag of their image",
    { gone, applications: [...cloudflare.applications.keys()], left },
  );
  // As a Worker deleted outside the behavior leaves them, among many others.
  const orphan = cloudflare.addApplication(`${BOXES}-codex`);
  const others = Array.from(
    { length: 150 },
    (_, i) => cloudflare.addApplication(`other-${i}-claude`).id,
  );
  const pages = cloudflare.seen.length;
  const again = await repo.run(
    "delete",
    { deleteConversations: "true" },
    "boxes",
  );
  const paged = cloudflare.seen.slice(pages)
    .filter((each) => each.endsWith("/containers/applications"));
  check(
    again.status === "deleted" && !cloudflare.applications.has(orphan.id) &&
      others.every((id) => cloudflare.applications.has(id)) &&
      paged.length >= 2,
    "delete again removes a container that outlived the Worker, found on every page, and nobody else's",
    { again, paged, left: cloudflare.applications.size },
  );
  for (const id of others) cloudflare.applications.delete(id);
}

/** Pack the extension as `swamp extension push` does, without publishing it. */
async function pack(repo: Repo): Promise<FakeRegistry> {
  const { cacheHash } = await repo.swamp([
    ...["extension", "quality", `${ROOT}manifest.yaml`],
    ...["--repo-dir", repo.dir],
  ]);
  const path = `.swamp/cache/packages/${cacheHash}/extension.tar.gz`;
  const manifest = await Deno.readTextFile(`${ROOT}manifest.yaml`);
  return new FakeRegistry({
    name: TYPE,
    version: /^version: "(.+)"$/m.exec(manifest)![1],
    archive: await Deno.readFile(`${repo.dir}/${path}`),
  });
}

export const deploySteps = {
  deploy: [
    "An installed copy deploys the app, is killed, goes on, and deletes it",
    async ({ dir, repo: packer, proxy }) => {
      await using cloudflare = new FakeCloudflare();
      await using registry = await pack(packer);
      await using images = await FakeImageRegistry.start(dir);
      const docker = `${dir}/docker.mjs`;
      await images.dockerShim(docker);
      const temp = `${dir}/deploy-tmp`;
      await Deno.mkdir(temp);
      await Deno.mkdir(`${dir}/installed`);
      const env = {
        CLOUDFLARE_API_BASE_URL: cloudflare.url,
        CLOUDFLARE_CONTAINER_REGISTRY: images.host,
        NODE_EXTRA_CA_CERTS: images.certFile,
        SWAMP_CLUB_URL: registry.url,
        TMPDIR: temp,
      };
      const repo = new Repo(`${dir}/installed`, {
        ...env,
        WRANGLER_DOCKER_BIN: docker,
      });
      const noDocker = new Repo(`${dir}/installed`, {
        ...env,
        WRANGLER_DOCKER_BIN: `${dir}/no-docker`,
      });
      const failure = (name: string, inputs: Record<string, string> = {}) =>
        repo.run(name, inputs, "app").then(() => "nothing", String);
      try {
        await repo.init();
        await repo.text(["extension", "pull", TYPE]);
        await repo.swamp(["vault", "put", "default", "CLOUDFLARE"], API_TOKEN);
        await repo.swamp([
          ...["behavior", "create", `${TYPE}/deployment`, "app"],
          ...["--global-arg", `workerName=${WORKER}`],
          ...["--global-arg", `accountId=${ACCOUNT_ID}`],
          ...["--global-arg", `apiToken=${secret("CLOUDFLARE")}`],
          ...["--global-arg", `agentToken=${secret("AGENT_TOKEN")}`],
          ...["--global-arg", `url=${PROXY}`],
        ]);
        const { status } = await repo.run("status", {}, "app");
        check(status === "missing", "status: there is no such Worker", status);

        cloudflare.add(WORKER);
        const refused = await failure("deploy");
        check(
          refused.includes("did not make") &&
            cloudflare.workers.get(WORKER)!.versions.length === 1,
          "deploy leaves someone else's Worker alone",
          refused,
        );
        cloudflare.workers.delete(WORKER);

        cloudflare.nextVersionId = (await app("/v3/info")).body.version;
        const uploaded = Promise.withResolvers<void>();
        cloudflare.hook = (method, path) => {
          if (method !== "PUT" || path !== UPLOAD) return;
          uploaded.resolve();
          return new Promise(() => {});
        };
        const child = repo.spawn(repo.method("deploy", {}, "app"));
        await Promise.race([
          uploaded.promise,
          child.status.then(() => Promise.reject(new Error("It ended early"))),
        ]);
        await killTree(child);
        cloudflare.hook = () => {};
        check(
          cloudflare.workers.has(WORKER),
          "killed after Cloudflare took the upload",
        );

        const record = await repo.run("deploy", {}, "app");
        console.log(`      ${JSON.stringify(record)}`);
        check(
          record.ready && record.url === PROXY && record.status === "deployed",
          "deploying again finishes it",
          record,
        );
        const left = [...Deno.readDirSync(temp)]
          .filter(({ name }) => name.startsWith("cloudflare-agents"));
        check(left.length === 0, "no folder is left, not even the killed one");
        const { metadata } = cloudflare.workers.get(WORKER)!.versions.at(-1)!;
        check(
          metadata.bindings.some(({ name, type, text }) =>
            name === "AGENT_TOKEN" && type === "secret_text" && text === TOKEN
          ),
          "the token went up as a secret, with the code",
        );

        await repo.swamp([
          ...["behavior", "create", `${TYPE}/runner`, "agent"],
          ...[
            "--global-arg",
            'url=${{ data.latest("app", "deployment").attributes.url }}',
          ],
          ...["--global-arg", `token=${secret("AGENT_TOKEN")}`],
        ]);
        // Held, so the prompt never gets to a model.
        const asked = proxy.holdNext("POST");
        const submit = repo.spawn(
          repo.method("submit", { name: "held", prompt: "Hello" }),
        );
        await Promise.race([
          asked,
          submit.output().then(({ stderr }) =>
            Promise.reject(new Error(new TextDecoder().decode(stderr)))
          ),
        ]);
        await killTree(submit);
        check(true, "a runner takes its address from the deployment's data");

        const kept = await failure("delete");
        check(
          kept.includes("deletes every conversation") &&
            cloudflare.workers.has(WORKER),
          "delete says what it destroys and waits for a yes",
          kept,
        );
        const gone = await repo.run(
          "delete",
          { deleteConversations: "true" },
          "app",
        );
        check(
          gone.status === "deleted" && !cloudflare.workers.has(WORKER),
          "then it deletes the Worker",
          gone,
        );

        await withContainers(repo, noDocker, cloudflare, images);
        check(
          cloudflare.unknown.length === 0,
          "Wrangler asked nothing that the fake account does not know",
          cloudflare.unknown,
        );
      } finally {
        await repo.forget();
        await removeLocalImages(images.host);
      }
    },
  ],
} satisfies Steps;
