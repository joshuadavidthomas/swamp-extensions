// SPDX-License-Identifier: MIT
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({ wrangler: { configPath: "./wrangler.test.json" } }),
  ],
  test: { include: ["test/**/*_test.ts"], testTimeout: 20_000 },
});
