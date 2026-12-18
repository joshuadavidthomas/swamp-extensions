// SPDX-License-Identifier: MIT
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const state = process.env.SIMULATOR_STATE;

export default defineConfig({
  plugins: [
    cloudflare({
      persistState: state ? { path: state } : undefined,
      types: { generate: false },
    }),
  ],
});
