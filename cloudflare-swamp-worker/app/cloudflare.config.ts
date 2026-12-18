// SPDX-License-Identifier: MIT
/** The app's Cloudflare project configuration. @module */
import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import values from "./config-values.json" with { type: "json" };

const appName = process.env.SWAMP_WORKER_APP_NAME ?? values.DEFAULT_APP_NAME;
const swampVersion = process.env.SWAMP_WORKER_SWAMP_VERSION ??
  values.SWAMP_VERSION;
const maxWorkers = process.env.SWAMP_WORKER_MAX_WORKERS ?? values.MAX_WORKERS;
const dockerfile = process.env.SWAMP_WORKER_DOCKERFILE ??
  "../image/Dockerfile";
const container = defineContainer({
  name: `${appName}-workercontainer`,
  schedulingPolicy: "durable-object",
  images: {
    worker: swampVersion === values.SWAMP_VERSION ? { dockerfile } : {
      dockerfile,
      buildVars: { SWAMP_IMAGE: `swampclub/swamp:${swampVersion}` },
    },
  },
  observability: { logs: { enabled: true } },
});

const testWorker = {
  name: values.TEST_APP_NAME,
  compatibilityDate: values.COMPATIBILITY_DATE,
  entrypoint: "test/worker.ts",
  exports: {
    Pool: exports.durableObject({ storage: "sqlite" }),
    WorkerContainer: exports.durableObject({ storage: "sqlite" }),
  },
  env: {
    APP: bindings.text(values.APP),
    SWAMP_VERSION: bindings.text("1.2.3"),
    CODEX_VERSION: bindings.text("4.5.6"),
    CLAUDE_VERSION: bindings.text("7.8.9"),
    MAX_WORKERS: bindings.text("3"),
    POOL_TOKEN: bindings.text(values.TEST_POOL_TOKEN),
    Pool: bindings.durableObject({
      worker: values.TEST_APP_NAME,
      exportName: "Pool",
    }),
    WorkerContainer: bindings.durableObject({
      worker: values.TEST_APP_NAME,
      exportName: "WorkerContainer",
    }),
  },
};

export default defineConfig(({ mode }) => ({
  worker: mode === "test" ? testWorker : {
    name: appName,
    compatibilityDate: values.COMPATIBILITY_DATE,
    entrypoint: "src/index.ts",
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true },
    exports: {
      Pool: exports.durableObject({ storage: "sqlite" }),
      WorkerContainer: exports.durableObject({
        storage: "sqlite",
        container,
      }),
    },
    env: {
      APP: bindings.text(values.APP),
      SWAMP_VERSION: bindings.text(swampVersion),
      CODEX_VERSION: bindings.text(values.CODEX_VERSION),
      CLAUDE_VERSION: bindings.text(values.CLAUDE_VERSION),
      MAX_WORKERS: bindings.text(maxWorkers),
      POOL_TOKEN: bindings.secret(),
      Pool: bindings.durableObject({
        worker: appName,
        exportName: "Pool",
      }),
      WorkerContainer: bindings.durableObject({
        worker: appName,
        exportName: "WorkerContainer",
      }),
    },
  },
  containers: mode === "test" ? undefined : [container],
}));
