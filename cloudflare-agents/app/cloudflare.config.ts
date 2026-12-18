// SPDX-License-Identifier: MIT
/** The app's Cloudflare project configuration. @module */
import { bindings, defineConfig, defineContainer, exports } from "cf/config";

const COMPATIBILITY_DATE = "2026-12-10";
const DEFAULT_PI_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const TEST_WORKER_NAME = "swamp-agents-test";
const TEST_AGENT_TOKEN = "test-token-0123456789";

const appName = process.env.SWAMP_AGENTS_WORKER_NAME ?? "swamp-agents";
const artifactsNamespace = process.env.SWAMP_AGENTS_ARTIFACTS_NAMESPACE ??
  "default";
const piModel = process.env.SWAMP_AGENTS_PI_MODEL ?? DEFAULT_PI_MODEL;
// Manual deploys carry this value, which never matches a behavior's marker.
const marker = process.env.SWAMP_AGENTS_MARKER ?? "@josh/cloudflare-agents";
const imageReference = process.env.SWAMP_AGENTS_IMAGE_REFERENCE || undefined;
const dockerfile = process.env.SWAMP_AGENTS_DOCKERFILE ||
  "./container/Dockerfile";

const container = defineContainer({
  name: `${appName}-piagent`,
  schedulingPolicy: "durable-object",
  images: {
    app: imageReference ? { reference: imageReference } : { dockerfile },
  },
  observability: { logs: { enabled: true } },
});

export default defineConfig(({ mode }) => {
  if (mode === "test") {
    return {
      worker: {
        name: TEST_WORKER_NAME,
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat", "experimental"],
        entrypoint: "test/worker.ts",
        exports: {
          PiAgent: exports.durableObject({ storage: "sqlite" }),
        },
        env: {
          PI_MODEL: bindings.text(DEFAULT_PI_MODEL),
          AGENT_TOKEN: bindings.text(TEST_AGENT_TOKEN),
          VERSION: bindings.versionMetadata(),
          LOADER: bindings.workerLoader(),
          PiAgent: bindings.durableObject({
            worker: TEST_WORKER_NAME,
            exportName: "PiAgent",
          }),
        },
      },
    };
  }
  return {
    worker: {
      name: appName,
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: ["nodejs_compat", "experimental"],
      entrypoint: "src/index.ts",
      workersDev: true,
      previewUrls: false,
      exports: {
        PiAgent: exports.durableObject({
          storage: "sqlite",
          container,
        }),
      },
      env: {
        PI_MODEL: bindings.text(piModel),
        SWAMP_DEPLOYMENT: bindings.text(marker),
        AGENT_TOKEN: bindings.secret(),
        ARTIFACTS: bindings.artifacts({
          namespace: artifactsNamespace,
          dev: { remote: false },
        }),
        PiAgent: bindings.durableObject({
          worker: appName,
          exportName: "PiAgent",
        }),
        AI: bindings.ai({ dev: { remote: true } }),
        VERSION: bindings.versionMetadata(),
        LOADER: bindings.workerLoader(),
      },
    },
    containers: [container],
  };
});
