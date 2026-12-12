/**
 * The committed API types must match `subspace-api/openapi.json`, and the
 * generated file must stay under its own size limit. The repository's
 * 1,024 KB large-file hook leaves this one generated file out, so this check
 * is what keeps it bounded. Regenerates into a temporary file and compares.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { projectRoot } from "./shared.ts";

import type { Finding } from "./shared.ts";

export const apiSpec = "../subspace-api/openapi.json";
export const apiTypesFile = "src/lib/api/generated/schema.d.ts";

/**
 * The largest the generated types may grow. The repository's large-file hook
 * stops other files at 1,024 KB; this file has its own, larger limit.
 */
export const largeFileLimit = 2 * 1024 * 1024;

const generator = fileURLToPath(
  new URL("../../node_modules/openapi-typescript/bin/cli.js", import.meta.url),
);

export function generateApiTypes(output: string) {
  execFileSync(process.execPath, [generator, apiSpec, "-o", output], {
    cwd: projectRoot,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

export function compareApiTypes(committed: string, fresh: string): Finding[] {
  const findings: Finding[] = [];

  if (committed !== fresh)
    findings.push({
      file: apiTypesFile,
      message: `out of date with ${apiSpec}; run pnpm api-types and commit the result`,
    });

  const size = Buffer.byteLength(fresh);

  if (size > largeFileLimit)
    findings.push({
      file: apiTypesFile,
      message: `${size} bytes is over the ${largeFileLimit}-byte large-file limit`,
    });

  return findings;
}

export function checkApiTypes(): Finding[] {
  const scratch = mkdtempSync(join(tmpdir(), "subspace-web-api-types-"));

  try {
    const output = join(scratch, "schema.d.ts");

    generateApiTypes(output);

    const committedPath = join(projectRoot, apiTypesFile);

    const committed = statSync(committedPath, { throwIfNoEntry: false })
      ? readFileSync(committedPath, "utf8")
      : "";

    return compareApiTypes(committed, readFileSync(output, "utf8"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
