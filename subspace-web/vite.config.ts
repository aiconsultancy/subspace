import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

import { readDemoBase } from "./scripts/demo/base.ts";
import { demoSite } from "./scripts/demo/vite-plugin.ts";

import type { Plugin, PluginOption } from "vite";

const apiOrigin = "http://127.0.0.1:3000";
const workerFile = "mockServiceWorker.js";
const mermaidAsset = "assets/mermaid/mermaid.min.js";
const fontFile = /\.(?:woff2?|ttf|otf)$/u;

/**
 * Serves MSW's service worker in mock mode only, so the production build
 * never contains it. Dev mode serves it from the package; a mock build
 * emits it beside the app.
 */
function workerSource() {
  return readFileSync(
    createRequire(import.meta.url).resolve(`msw/${workerFile}`),
  );
}

function mockServiceWorker(): Plugin {
  return {
    name: "subspace:mock-service-worker",
    apply: (_config, { mode }) => mode === "mock",
    configureServer(server) {
      server.middlewares.use(`/${workerFile}`, (_request, response) => {
        response.setHeader("Content-Type", "text/javascript");
        response.end(workerSource());
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: workerFile,
        source: workerSource(),
      });
    },
  };
}

function mermaidScript() {
  return readFileSync(
    createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js"),
  );
}

/** Serve the bundled, classic Mermaid script only inside the preview frame. */
function mermaidRenderer(): Plugin {
  return {
    name: "subspace:mermaid-renderer",
    configureServer(server) {
      server.middlewares.use(`/${mermaidAsset}`, (_request, response) => {
        response.setHeader("Content-Type", "text/javascript");
        response.end(mermaidScript());
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: mermaidAsset,
        source: mermaidScript(),
      });
    },
  };
}

const testing = process.env["VITEST"] === "true";

const plugins: PluginOption[] = [
  ...(testing
    ? []
    : [
        tanstackRouter({
          target: "react",
          autoCodeSplitting: true,
          codeSplittingOptions: {
            defaultBehavior: [
              ["component"],
              ["pendingComponent"],
              ["errorComponent"],
              ["notFoundComponent"],
            ],
          },
          routesDirectory: "./src/routes",
          generatedRouteTree: "./src/routeTree.gen.ts",
          quoteStyle: "double",
          addExtensions: true,
        }),
      ]),
  react(),
  tailwindcss(),
  mockServiceWorker(),
  mermaidRenderer(),
  demoSite(),
];

// Build the tab separately so its SDK and chunks stay out of the web entry.
export default defineConfig(({ mode }) => ({
  // Only the demo sits in a folder of another site; the API serves the app at `/`.
  base: mode === "demo" ? readDemoBase() : "/",
  // Declared in `src/env.d.ts`. Vitest would hand them on as text, and "false"
  // counts as true, so unit tests leave them unset.
  define:
    mode === "test"
      ? {}
      : {
          "import.meta.env.MOCK_API": mode === "mock" || mode === "demo",
          "import.meta.env.DEMO": mode === "demo",
        },
  plugins: mode === "teams-files" ? [react(), tailwindcss()] : plugins,
  resolve: {
    alias: { "@": fileURLToPath(new URL("src", import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: apiOrigin },
      "/health": { target: apiOrigin },
      "/config.json": { target: apiOrigin },
    },
  },
  build: {
    // Keep the main entry’s preload list compact as more routes share UI chunks.
    rolldownOptions:
      mode === "teams-files"
        ? { input: fileURLToPath(new URL("teams-files.html", import.meta.url)) }
        : { output: { chunkFileNames: "assets/[hash:7].js" } },
    copyPublicDir: mode !== "teams-files",
    outDir: "dist",
    emptyOutDir: mode !== "teams-files",
    // The API's Content Security Policy allows fonts from the app's own
    // origin only (`font-src 'self'`), so a small font subset must stay a
    // file rather than become a `data:` URL.
    assetsInlineLimit: (file) => (fontFile.test(file) ? false : undefined),
  },
  test: {
    env: { TZ: "UTC" },
    restoreMocks: true,
    projects:
      mode === "irc"
        ? [
            {
              extends: true,
              test: {
                name: "irc",
                environment: "node",
                include: ["src/lib/irc/server.live.test.ts"],
                globalSetup: ["./scripts/irc-server.ts"],
                setupFiles: ["./scripts/irc-page.ts"],
              },
            },
          ]
        : [
            {
              extends: true,
              test: {
                name: "app",
                environment: "jsdom",
                include: ["src/**/*.test.{ts,tsx}"],
                // Needs Docker; `pnpm check:irc` runs it.
                exclude: ["src/lib/irc/server.live.test.ts"],
                setupFiles: ["./src/test/setup.ts"],
                // Several times the wait in `src/test/setup.ts`.
                testTimeout: 15_000,
              },
            },
            {
              extends: true,
              test: {
                name: "scripts",
                environment: "node",
                include: ["scripts/**/*.test.ts"],
              },
            },
          ],
  },
}));
