// SPDX-License-Identifier: MIT
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "artifacts-simulator",
    entrypoint,
    compatibilityDate: "2026-12-10",
    env: {
      ARTIFACTS: bindings.artifacts({
        namespace: "default",
        dev: { remote: false },
      }),
      API_TOKEN: bindings.text(process.env.API_TOKEN ?? ""),
      GIT_PROXY_ORIGIN: bindings.text(process.env.GIT_PROXY_ORIGIN ?? ""),
    },
  },
});
