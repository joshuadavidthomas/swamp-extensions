// SPDX-License-Identifier: MIT
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({ wrangler: { configPath: "./wrangler.test.json" } }),
  ],
  resolve: {
    // The Git server uses Deno's npm specifier; Vite resolves it from here.
    alias: { "npm:zod@4": "zod" },
    // One copy of Pi's module state for the harness and the app.
    dedupe: [
      "@earendil-works/chord",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-durable",
      "@earendil-works/pi-telemetry",
    ],
  },
  test: {
    include: ["test/**/*_test.ts"],
    // The Workers runtime cannot start Git, so the server runs outside it.
    globalSetup: "../scripts/git_server.ts",
    testTimeout: 20_000,
  },
});
