import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// swamp writes .swamp-platform on app init, dev and build
import { swampApp } from "./.swamp-platform/app-sdk/vite.ts";

/**
 * The PDF reader fetches these by name when it meets a JPEG 2000, JBIG2 or fax
 * picture. An app's frame may not run WebAssembly, so these are the plain
 * JavaScript versions.
 */
function pdfDecoders(): Plugin {
  const { resolve } = createRequire(import.meta.url);
  const files = ["openjpeg_nowasm_fallback.js", "jbig2_nowasm_fallback.js"];
  return {
    name: "pdf-decoders",
    generateBundle() {
      for (const file of files) {
        this.emitFile({
          type: "asset",
          fileName: `pdf/${file}`,
          source: readFileSync(resolve(`pdfjs-dist/wasm/${file}`)),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), swampApp(), pdfDecoders()],
});
