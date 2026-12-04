/**
 * Proves the type checkers check TSX: a component given a wrong prop type
 * must fail both tsrs and tsc. Guards against a checker that silently skips
 * `.tsx` files and reports success.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { projectRoot } from "./lint-config.ts";

const scratch = mkdtempSync(
  join(projectRoot, "node_modules", ".tsx-negative-"),
);

writeFileSync(
  join(scratch, "broken.tsx"),
  [
    "function Badge({ count }: { readonly count: number }) {",
    "  return <span>{count}</span>;",
    "}",
    "",
    'export const broken = <Badge count="three" />;',
    "",
  ].join("\n"),
);

writeFileSync(
  join(scratch, "tsconfig.json"),
  JSON.stringify({
    extends: join(projectRoot, "tsconfig.base.json"),
    compilerOptions: { types: [] },
    files: ["broken.tsx"],
  }),
);

function typecheck(entry: string) {
  return spawnSync(
    process.execPath,
    [entry, "--noEmit", "-p", join(scratch, "tsconfig.json")],
    { cwd: projectRoot, encoding: "utf8" },
  );
}

describe("type checkers on TSX", () => {
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it.each([
    ["tsrs", "../node_modules/tsrs/bin/tsrs"],
    ["tsc", "../node_modules/typescript/bin/tsc"],
  ])("%s rejects a wrong prop type", (_name, entry) => {
    const result = typecheck(fileURLToPath(new URL(entry, import.meta.url)));

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("broken.tsx");
    expect(result.stdout).toContain("TS2322");
  });
});
