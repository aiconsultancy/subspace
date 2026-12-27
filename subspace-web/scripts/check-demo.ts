/**
 * Checks the public demo in `dist-demo/`: it holds the mock API but no
 * service worker, everything it loads is under `SUBSPACE_DEMO_BASE`, its
 * host can read which addresses are pages, and nothing installs it or lists
 * it in searches.
 *
 * Usage: SUBSPACE_DEMO_BASE=/subspace/demo/ node scripts/check-demo.ts
 */
import { join } from "node:path";

import {
  missingTraces,
  mockMarkers,
  mockOnlyFiles,
  readDist,
} from "./conventions/check-dist.ts";
import { formatFindings, projectRoot } from "./conventions/shared.ts";
import { readDemoBase } from "./demo/base.ts";
import { routePrefixesFile } from "./demo/route-prefixes.ts";

import type { DistFile } from "./conventions/check-dist.ts";
import type { Finding } from "./conventions/shared.ts";

const demoDirectory = "dist-demo";

/** Addresses on the host that the HTML and styles load from outside `base`. */
function addressesOutside(files: readonly DistFile[], base: string) {
  return files.flatMap((file) => {
    if (!/\.(?:css|html)$/u.test(file.path)) return [];

    const addresses = file.content
      .toString("utf8")
      .matchAll(/(?:\b(?:src|href)=|url\(\s*)["']?(?<address>\/[^"')\s>]*)/gu);

    return [...addresses].flatMap(({ groups }): Finding[] => {
      const address = groups?.["address"];

      return address === undefined || address.startsWith(base)
        ? []
        : [{ file: file.path, message: `loads ${address}, outside ${base}` }];
    });
  });
}

/** What is wrong with a demo built for the folder `base` of another site. */
export function checkDemoDist(files: readonly DistFile[], base: string) {
  const text = (path: string) =>
    files.find((file) => file.path === path)?.content.toString("utf8") ?? "";

  const html = text("index.html");
  const findings = addressesOutside(files, base);

  for (const marker of missingTraces(files, mockMarkers))
    findings.push({
      file: demoDirectory,
      message: `the demo lacks "${marker}": it has no mock API`,
    });

  for (const { path } of files)
    if (mockOnlyFiles.some((name) => path.endsWith(name)))
      findings.push({ file: path, message: "the demo uses no service worker" });

  if (!/<meta name="robots" content="noindex"/u.test(html))
    findings.push({ file: "index.html", message: "lacks the noindex tag" });

  if (html.includes('rel="manifest"'))
    findings.push({ file: "index.html", message: "links to a web manifest" });

  if (!/^\["[^\]]+"\]\s*$/u.test(text(routePrefixesFile)))
    findings.push({
      file: routePrefixesFile,
      message: "is missing or lists no pages, so its host cannot answer them",
    });

  return findings;
}

function main() {
  const base = readDemoBase();
  const files = readDist(join(projectRoot, demoDirectory));
  const findings = checkDemoDist(files, base);

  if (findings.length > 0) {
    console.error(formatFindings(findings));
    process.exitCode = 1;
  } else
    console.log(`Demo: everything it loads is in ${base}; no service worker.`);
}

if (import.meta.main) main();
