/**
 * Applies the tool-fixable lint rules and Oxfmt until a round changes
 * nothing: six syntax fixes (type-aware), then the statement-spacing rule,
 * then Oxfmt. It never applies suggestions or dangerous fixes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  generalExclusions,
  lintRoots,
  oxfmtEntry,
  oxlintEntry,
  projectRoot,
  readLintConfig,
  spacingRule,
} from "./lint-config.ts";

const toolRules = [
  "eslint/capitalized-comments",
  "typescript/array-type",
  "typescript/consistent-indexed-object-style",
  "typescript/prefer-readonly",
  "unicorn/no-hex-escape",
  "unicorn/numeric-separators-style",
];

function treeDigest() {
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "."],
    { cwd: projectRoot, encoding: "utf8" },
  ).split("\0");

  const digest = createHash("sha256");

  for (const path of new Set(files)) {
    const full = join(projectRoot, path);

    if (!path || !lstatSync(full, { throwIfNoEntry: false })?.isFile())
      continue;
    digest
      .update(`${path}\0`)
      .update(createHash("sha256").update(readFileSync(full)).digest());
  }

  return digest.digest("hex");
}

const config = readLintConfig();
const excluded = generalExclusions(config);

const lintIgnores = [
  ...config.ignorePatterns,
  ...excluded.map((path) => `/${path}`),
].flatMap((pattern) => ["--ignore-pattern", pattern]);

const scratch = mkdtempSync(join(tmpdir(), "subspace-web-format-"));

/* Each rule runs with the options the general set gives it. */
const generalRules =
  config.overrides.find(({ excludeFiles }) => excludeFiles !== undefined)
    ?.rules ?? {};

function fixConfig(name: string, rules: readonly string[]) {
  const path = join(scratch, name);

  const plugins = rules.includes(spacingRule)
    ? config.jsPlugins.map((plugin) => ({
        ...plugin,
        specifier: resolve(projectRoot, plugin.specifier),
      }))
    : [];

  writeFileSync(
    path,
    JSON.stringify({
      plugins: config.plugins,
      categories: { correctness: "off" },
      jsPlugins: plugins,
      rules: Object.fromEntries(
        rules.map((rule) => [rule, generalRules[rule] ?? "error"]),
      ),
    }),
  );

  return path;
}

function fix(configPath: string, options: readonly string[]) {
  const attempt = spawnSync(
    process.execPath,
    [
      oxlintEntry,
      "-c",
      configPath,
      "--disable-nested-config",
      "--fix",
      ...lintIgnores,
      ...options,
      ...lintRoots,
    ],
    { cwd: projectRoot, stdio: "inherit" },
  );

  if (attempt.error) throw attempt.error;

  if (attempt.status !== 0 && attempt.status !== 1)
    throw new Error(`Oxlint fix failed: ${attempt.status ?? attempt.signal}`);

  return attempt.status === 0;
}

try {
  const syntax = fixConfig("syntax.json", toolRules);
  const spacing = fixConfig("spacing.json", [spacingRule]);
  const formatPaths = [".", ...excluded.map((path) => `!${path}`)];
  let previous = treeDigest();
  let settled = false;

  for (let round = 1; round <= 4; round++) {
    const syntaxPassed = fix(syntax, ["--type-aware"]);
    const spacingPassed = fix(spacing, []);

    execFileSync(process.execPath, [oxfmtEntry, "--write", ...formatPaths], {
      cwd: projectRoot,
      stdio: "inherit",
    });

    const current = treeDigest();

    if (current === previous) {
      if (!syntaxPassed || !spacingPassed)
        throw new Error("Oxlint could not fix every selected finding");
      console.log(
        `Format fixed point: ${round - 1} changed rounds, one unchanged`,
      );
      settled = true;
      break;
    }

    previous = current;
  }

  if (!settled)
    throw new Error("Formatting did not converge within four rounds");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
