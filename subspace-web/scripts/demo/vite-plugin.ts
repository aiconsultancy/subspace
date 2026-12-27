import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { routePrefixes, routePrefixesFile } from "./route-prefixes.ts";

import type { Plugin } from "vite";

const routeTree = fileURLToPath(
  new URL("../../src/routeTree.gen.ts", import.meta.url),
);

/** Files that only make the app installable, which the demo is not. */
const installFiles = [
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
];

/**
 * What the demo build adds to and takes from the app: search engines leave
 * it out, browsers do not offer to install it, and `route-prefixes.json`
 * tells its host which addresses are pages.
 */
export function demoSite(): Plugin {
  let outDir = "";

  return {
    name: "subspace:demo-site",
    apply: (_config, { mode }) => mode === "demo",
    configResolved({ root, build }) {
      outDir = resolve(root, build.outDir);
    },
    transformIndexHtml(html) {
      return {
        html: html.replace(/\s*<link rel="manifest"[^>]*>/u, ""),
        tags: [
          {
            tag: "meta",
            attrs: { name: "robots", content: "noindex" },
            injectTo: "head",
          },
        ],
      };
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: routePrefixesFile,
        source: `${JSON.stringify(routePrefixes(readFileSync(routeTree, "utf8")))}\n`,
      });
    },
    closeBundle() {
      for (const file of installFiles)
        rmSync(join(outDir, file), { force: true });
    },
  };
}
