/**
 * Serves `dist-demo/` as a static host of another site would: the demo's
 * folder and nothing else, with the pages in `route-prefixes.json`
 * rewritten to its `index.html`. The end-to-end tests run against it.
 *
 * Usage: SUBSPACE_DEMO_BASE=/subspace/demo/ node scripts/serve-demo.ts [--port 4173]
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { parseArgs } from "node:util";

import { projectRoot } from "./conventions/shared.ts";
import { readDemoBase } from "./demo/base.ts";
import { routePrefixesFile } from "./demo/route-prefixes.ts";

const mediaTypes: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const { values } = parseArgs({
  options: { port: { type: "string", default: "4173" } },
});

const base = readDemoBase();
const folder = join(projectRoot, "dist-demo");

const pages: unknown = JSON.parse(
  readFileSync(join(folder, routePrefixesFile), "utf8"),
);

const prefixes = new Set<unknown>(Array.isArray(pages) ? pages : []);

/** The file a host sends for an address, or null for "not found". */
function fileFor(pathname: string) {
  if (!`${pathname}/`.startsWith(base)) return null;

  const path = normalize(`/${pathname.slice(base.length)}`);
  const [, first] = path.split("/");

  return path === "/" || prefixes.has(first) ? "/index.html" : path;
}

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");

  try {
    const file = fileFor(decodeURIComponent(pathname));

    if (file === null) throw new Error("outside the demo");

    const body = readFileSync(join(folder, file));

    response.setHeader("Content-Type", mediaTypes[extname(file)] ?? "");
    response.end(body);
  } catch {
    response.statusCode = 404;
    response.end("Not found");
  }
});

server.listen(Number(values.port), "127.0.0.1", () => {
  console.log(`Demo at http://localhost:${values.port}${base}`);
});
