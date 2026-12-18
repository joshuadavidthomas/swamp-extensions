// SPDX-License-Identifier: MIT
/**
 * Acceptance of the deployment behavior. The extension is installed from its
 * real package, and the real `cf` builds and uploads the app to an account
 * that is kept in memory. The address it gets is the app in `cf dev`.
 *
 * @module
 */
import {
  app,
  check,
  killTree,
  PROXY,
  Repo,
  ROOT,
  type Steps,
  TOKEN,
} from "./acceptance_support.ts";
import { ACCOUNT_ID, API_TOKEN, FakeCloudflare } from "./cloudflare_api.ts";
import { FakeRegistry } from "./registry.ts";

const TYPE = "@josh/cloudflare-agents";
const WORKER = "acceptance-agents";
const APPLICATION = `${WORKER}-piagent`;
const UPLOAD = `/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER}`;
const NAMESPACE = "acceptance-pi";

const secret = (name: string) => `\${{ vault.get("default", "${name}") }}`;

/**
 * A Docker CLI that records pushed tags and pushes nothing. cf builds,
 * tags, pushes, and inspects through it.
 */
const FAKE_DOCKER = `#!/bin/sh
DIGEST=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
REGISTRY="\${CLOUDFLARE_CONTAINER_REGISTRY:-registry.cloudflare.com}"
case "$1" in
  build|login)
    cat >/dev/null
    exit 0
    ;;
  push)
    if [ -n "$TMPDIR" ]; then printf '%s\\n' "$2" >> "$TMPDIR/docker-pushes"; fi
    exit 0
    ;;
  context)
    echo 'unix:///var/run/docker.sock'
    exit 0
    ;;
  image)
    if [ "$2" = "inspect" ]; then
      case "$5" in
        *RepoDigests*)
          case "$3" in
            "$REGISTRY"/*)
              printf '["%s@sha256:%s"]\\n' "\${3%:*}" "$DIGEST"
              ;;
            *)
              echo '[]'
              ;;
          esac
          ;;
        *)
          echo '1048576 2'
          ;;
      esac
    fi
    exit 0
    ;;
  manifest)
    printf '{"Descriptor":{"digest":"sha256:%s"}}\\n' "$DIGEST"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;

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

/** A self-signed certificate for the fake registry, trusted by cf. */
async function makeCertificate(
  dir: string,
): Promise<{ cert: string; key: string }> {
  const cert = `${dir}/cert.pem`;
  const key = `${dir}/key.pem`;
  const { success, stderr } = await new Deno.Command("openssl", {
    args: [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!success) {
    throw new Error(`openssl: ${new TextDecoder().decode(stderr)}`);
  }
  return { cert, key };
}

export const deploySteps = {
  deploy: [
    "An installed copy deploys the app, is killed, goes on, and deletes it",
    async ({ dir, repo: packer, proxy }) => {
      const temp = `${dir}/deploy-tmp`;
      await Deno.mkdir(temp);
      const certificate = await makeCertificate(temp);
      await using cloudflare = new FakeCloudflare({
        cert: await Deno.readTextFile(certificate.cert),
        key: await Deno.readTextFile(certificate.key),
      });
      await using registry = await pack(packer);
      await Deno.mkdir(`${dir}/installed`);
      const fakeBin = `${dir}/fake-bin`;
      await Deno.mkdir(fakeBin);
      const docker = `${fakeBin}/docker`;
      await Deno.writeTextFile(docker, FAKE_DOCKER, { mode: 0o755 });
      await Deno.chmod(docker, 0o755);
      const env = {
        CLOUDFLARE_API_BASE_URL: cloudflare.url,
        CLOUDFLARE_CONTAINER_REGISTRY: cloudflare.registry,
        NODE_EXTRA_CA_CERTS: certificate.cert,
        PATH: `${fakeBin}:${Deno.env.get("PATH") ?? ""}`,
        SWAMP_CLUB_URL: registry.url,
        TMPDIR: temp,
      };
      const repo = new Repo(`${dir}/installed`, env);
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
          ...["--global-arg", `artifactsNamespace=${NAMESPACE}`],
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
        const endedEarly = child.output().then(({ code, stdout, stderr }) => {
          const text = new TextDecoder().decode(stdout) +
            new TextDecoder().decode(stderr);
          throw new Error(`It ended early (${code}): ${text}`);
        });
        await Promise.race([uploaded.promise, endedEarly]);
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
        check(
          metadata.bindings.some(({ name, type, namespace }) =>
            name === "ARTIFACTS" && type === "artifacts" &&
            namespace === NAMESPACE
          ),
          "the Artifacts namespace went up on the binding",
          metadata.bindings,
        );
        check(
          cloudflare.applicationNames.includes(APPLICATION),
          "deploy made the container application",
          cloudflare.applicationNames,
        );
        // The fake Docker CLI records the image tags cf pushed.
        const pushed = (await Deno.readTextFile(`${temp}/docker-pushes`)
          .catch(() => ""))
          .split("\n").filter(Boolean);
        for (const tag of pushed) cloudflare.addImage(tag);
        check(
          pushed.some((tag) => tag.includes(APPLICATION)),
          "cf pushed an image for the container application",
          pushed,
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
        check(
          cloudflare.applicationNames.length === 0,
          "and its container application",
          cloudflare.applicationNames,
        );
        check(
          Object.keys(cloudflare.imageTags).every((name) =>
            !name.endsWith(APPLICATION)
          ),
          "and its images",
          cloudflare.imageTags,
        );
        check(
          cloudflare.unknown.length === 0,
          "cf asked nothing that the fake account does not know",
          cloudflare.unknown,
        );
      } finally {
        await repo.forget();
      }
    },
  ],
} satisfies Steps;
