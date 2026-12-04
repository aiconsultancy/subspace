/**
 * Keeps the per-file lists in `.oxlintrc.json` honest. Ceiling lists and
 * exception lists may only shrink: a listed file must still need its place,
 * and a ceiling must not sit above the largest value in its files.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";

import { oxlintEntry, projectRoot, readLintConfig } from "./lint-config.ts";

import type { JsPlugin, LintConfig, Override, RuleMap } from "./lint-config.ts";

/** Ceiling rules whose per-file lists in `.oxlintrc.json` may only shrink. */
export const ceilingRules = [
  "eslint/max-lines-per-function",
  "eslint/max-statements",
  "eslint/max-params",
  "eslint/max-depth",
  "eslint/complexity",
  "unicorn/max-nested-calls",
  "eslint/max-classes-per-file",
] as const;

type Rule = (typeof ceilingRules)[number];

interface Structural {
  readonly name: string;
  readonly files: readonly string[];
  readonly offCeilings: boolean;
}

/**
 * Overrides that turn rules off for a kind of file, not for listed places.
 * Each is matched by its exact set of `files`. Every other override must be
 * the general set, a ceiling list or an exception list.
 */
export const structuralOverrides: readonly Structural[] = [
  {
    name: "tests",
    files: [
      "e2e/**",
      "scripts/**/*.test.ts",
      "src/**/*.test.{ts,tsx}",
      "src/test/**",
    ],
    offCeilings: true,
  },
  {
    name: "Node code",
    files: ["*.config.ts", "e2e/**", "scripts/**"],
    offCeilings: false,
  },
  { name: "config files", files: ["*.config.ts"], offCeilings: false },
  {
    name: "generated UI",
    files: ["src/components/ui/**"],
    offCeilings: false,
  },
];

/** Keys the check allows in each part of `.oxlintrc.json`. */
const allowedKeys = {
  top: [
    "$schema",
    "categories",
    "ignorePatterns",
    "jsPlugins",
    "overrides",
    "plugins",
    "rules",
  ],
  general: ["env", "excludeFiles", "files", "globals", "rules"],
  list: ["files", "rules"],
} as const;

const categories = Object.fromEntries(
  [
    "correctness",
    "suspicious",
    "pedantic",
    "style",
    "perf",
    "restriction",
    "nursery",
  ].map((name) => [name, "off"]),
);

const offValues: ReadonlySet<unknown> = new Set(["off", "allow", 0]);

export function isOff(value: unknown) {
  return offValues.has(Array.isArray(value) ? value[0] : value);
}

function isCeiling(name: string): name is Rule {
  return ceilingRules.some((rule) => rule === name);
}

interface CeilingSetting {
  readonly options: RuleMap;
  readonly max: number;
}

function ceilingSetting(value: unknown, at: string): CeilingSetting {
  if (!Array.isArray(value) || value.length !== 2 || value[0] !== "error")
    throw new Error(`${at}: a ceiling is ["error", { "max": n }]`);

  const options: unknown = value[1];

  if (typeof options !== "object" || options === null)
    throw new Error(`${at}: a ceiling is ["error", { "max": n }]`);

  const max = "max" in options ? options.max : undefined;

  if (typeof max !== "number" || !Number.isInteger(max))
    throw new TypeError(`${at}: "max" must be an integer`);

  return { options: { ...options }, max };
}

/** Oxlint reports a rule as `plugin(name)`; the config names it `plugin/name`. */
export function ruleOf(code: string) {
  const match = /^([\w-]+)\(([\w-]+)\)$/u.exec(code);

  return match ? `${match[1]}/${match[2]}` : code;
}

interface Finding {
  readonly file: string;
  readonly rule: string;
  readonly value: number | undefined;
}

interface Run {
  readonly scratch: string;
  readonly builtins: readonly string[];
  readonly plugins: readonly JsPlugin[];
  readonly typeAware: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReport(output: unknown) {
  if (
    !isRecord(output) ||
    !Array.isArray(output["diagnostics"]) ||
    typeof output["number_of_files"] !== "number" ||
    typeof output["number_of_rules"] !== "number"
  )
    throw new Error("oxlint output is not the JSON report");

  const diagnostics = output["diagnostics"].map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry["code"] !== "string" ||
      typeof entry["filename"] !== "string" ||
      typeof entry["message"] !== "string"
    )
      throw new Error("oxlint reported a diagnostic without code or file");

    return {
      code: entry["code"],
      filename: entry["filename"],
      message: entry["message"],
    };
  });

  return {
    diagnostics,
    files: output["number_of_files"],
    rules: output["number_of_rules"],
  };
}

/**
 * Runs Oxlint with only `rules` on. Any doubt fails: an exit status other
 * than 0 or 1, no output, output that is not the JSON report, or a report
 * that did not lint every file with every rule.
 */
function lint(run: Run, rules: RuleMap, files: readonly string[]) {
  const path = join(run.scratch, `run-${randomUUID()}.json`);

  const jsPlugins = run.plugins.map(({ name, specifier }) => ({
    name,
    specifier: specifier.startsWith(".")
      ? resolve(projectRoot, specifier)
      : specifier,
  }));

  writeFileSync(
    path,
    JSON.stringify({ plugins: run.builtins, categories, jsPlugins, rules }),
  );

  // Oxlint exits right after it writes, so a large report through a pipe
  // Is cut short. A file receives all of it.
  const outputPath = `${path}.out`;
  const sink = openSync(outputPath, "w");

  const result = spawnSync(
    process.execPath,
    [
      oxlintEntry,
      "-c",
      path,
      "--disable-nested-config",
      ...(run.typeAware ? ["--type-aware"] : []),
      "--format",
      "json",
      ...files,
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", sink, "pipe"],
    },
  );

  closeSync(sink);

  const stdout = readFileSync(outputPath, "utf8");
  const detail = `${result.stderr}${result.error?.message ?? ""}`.trim();

  if (result.status !== 0 && result.status !== 1)
    throw new Error(
      `oxlint failed (status ${String(result.status)}): ${detail}`,
    );

  if (!stdout.trim())
    throw new Error(`oxlint gave no output; nothing was checked. ${detail}`);

  let output: unknown;

  try {
    output = JSON.parse(stdout);
  } catch {
    throw new Error(
      `oxlint output is not a JSON report: ${stdout.slice(0, 500)} ${detail}`,
    );
  }

  const report = parseReport(output);

  if (report.files !== files.length)
    throw new Error(`oxlint linted ${report.files} of ${files.length} files`);

  const names = Object.keys(rules);

  if (report.rules !== names.length)
    throw new Error(
      `oxlint ran ${report.rules} of ${names.length} rules: ${names.join(", ")}`,
    );

  return report.diagnostics.map(({ code, filename, message }): Finding => {
    const number = /\((\d+)\)|complexity of (\d+)/u.exec(message);

    return {
      file: filename,
      rule: ruleOf(code),
      value: number ? Number(number[1] ?? number[2]) : undefined,
    };
  });
}

interface CeilingList {
  readonly files: readonly string[];
  readonly setting: CeilingSetting;
}

interface ExceptionList {
  readonly at: string;
  readonly files: readonly string[];
  readonly rules: readonly string[];
}

export interface Plan {
  readonly general: RuleMap;
  readonly excluded: ReadonlySet<string>;
  readonly ceilings: Map<Rule, CeilingList>;
  readonly exceptions: ExceptionList[];
  readonly structural: { readonly entry: Structural; readonly off: string[] }[];
  readonly failures: string[];
}

function describe(index: number, { files = [] }: Override) {
  const shown = files.slice(0, 3).join(", ");

  return `override ${index} (${shown}${files.length > 3 ? ", …" : ""})`;
}

function sameFiles(files: readonly string[], expected: readonly string[]) {
  return (
    files.length === expected.length &&
    [...files].toSorted().join("\n") === [...expected].toSorted().join("\n")
  );
}

function structuralOf(files: readonly string[]) {
  return structuralOverrides.find((entry) => sameFiles(files, entry.files));
}

function classifyStructural(
  plan: Plan,
  at: string,
  entry: Structural,
  rules: RuleMap,
) {
  const names = Object.keys(rules);

  if (names.some((name) => !isOff(rules[name])))
    plan.failures.push(
      `${at}: the ${entry.name} override may only turn rules off`,
    );

  if (entry.offCeilings)
    for (const name of ceilingRules)
      if (!isOff(rules[name]))
        plan.failures.push(
          `${at}: the ${entry.name} override must turn ${name} off`,
        );

  plan.structural.push({ entry, off: names });
}

function classifyList(plan: Plan, at: string, entry: Override) {
  const { files = [], rules = {} } = entry;
  const names = Object.keys(rules);
  const [first] = names;

  if (names.length === 1 && first && isCeiling(first) && !isOff(rules[first])) {
    if (plan.ceilings.has(first))
      plan.failures.push(`${first}: more than one list (${at})`);
    plan.ceilings.set(first, {
      files,
      setting: ceilingSetting(rules[first], at),
    });

    return;
  }

  if (names.length > 0 && names.every((name) => isOff(rules[name]))) {
    for (const name of names.filter((item) => isCeiling(item)))
      plan.failures.push(
        `${at}: turns the ceiling rule ${name} off; list the file in the ${name} list instead`,
      );

    for (const name of names) {
      const on = plan.general[name];

      if (on === undefined || isOff(on))
        plan.failures.push(
          `${at}: ${name} is not on in the general set, so this list turns nothing off`,
        );
    }

    plan.exceptions.push({
      at,
      files,
      rules: names.filter((name) => !isCeiling(name)),
    });

    return;
  }

  plan.failures.push(
    `${at}: names ${names.join(", ") || "no rules"}; a ceiling list names one ceiling rule, an exception list only turns rules off`,
  );
}

/** Puts every override in exactly one kind; an override of no kind fails. */
function classify(plan: Plan, index: number, entry: Override) {
  if (entry.excludeFiles) return;

  const at = describe(index, entry);
  const structural = structuralOf(entry.files ?? []);

  if (structural) classifyStructural(plan, at, structural, entry.rules ?? {});
  else classifyList(plan, at, entry);
}

/** The structural override that already turns `rule` off for `file`. */
function coveredBy(plan: Plan, file: string, rule: string) {
  return plan.structural.find(
    ({ entry, off }) =>
      off.includes(rule) &&
      entry.files.some((pattern) => matchesGlob(file, pattern)),
  );
}

function checkPaths(
  plan: Plan,
  owner: string,
  files: readonly string[],
  rules: readonly string[],
) {
  const sorted = [...new Set(files)].toSorted();

  if (files.join("\n") !== sorted.join("\n"))
    plan.failures.push(`${owner}: list files must be unique and sorted`);

  for (const file of files) {
    const covered = rules.map((rule) => coveredBy(plan, file, rule));

    if (/[*?[\]{}!]/u.test(file))
      plan.failures.push(`${owner}: ${file} is a pattern; list literal paths`);
    else if (plan.excluded.has(file))
      plan.failures.push(
        `${owner}: ${file} is left out of the general set already`,
      );
    else if (covered.some(Boolean))
      plan.failures.push(
        `${owner}: ${file} is covered by the ${covered.find(Boolean)?.entry.name} override, which turns the rule off already`,
      );
    else if (!existsSync(join(projectRoot, file)))
      plan.failures.push(`${owner}: ${file} does not exist; remove it`);
  }
}

function keyFailures(value: Record<string, unknown>, at: string) {
  const allowed =
    "excludeFiles" in value ? allowedKeys.general : allowedKeys.list;

  return Object.keys(value)
    .filter((key) => !allowed.some((name) => name === key))
    .map((key) => `${at}: key "${key}" is not allowed here`);
}

/** Refuses keys the check does not read, and overrides with no files. */
export function checkKeys(config: LintConfig) {
  const { raw } = config;

  if (!isRecord(raw)) return ["the configuration is not a JSON object"];

  const failures = Object.keys(raw)
    .filter((key) => !allowedKeys.top.some((name) => name === key))
    .map((key) => `top level: key "${key}" is not allowed`);

  const overrides = Array.isArray(raw["overrides"]) ? raw["overrides"] : [];

  for (const [index, entry] of overrides.entries()) {
    const parsed = config.overrides[index];

    if (!isRecord(entry) || !parsed) {
      failures.push(`override ${index}: not a JSON object`);
      continue;
    }

    const at = describe(index, parsed);

    failures.push(...keyFailures(entry, at));

    if ((parsed.files ?? []).length === 0)
      failures.push(`${at}: lists no files`);
  }

  return failures;
}

/** Reads the configuration into a plan of lists to check. */
export function planOf(config: LintConfig): Plan {
  const keys = checkKeys(config);

  if (keys.length > 0) throw new Error(keys.toSorted().join("\n"));

  const generalSets = config.overrides.filter(
    ({ excludeFiles }) => excludeFiles,
  );

  const [generalSet] = generalSets;

  const plan: Plan = {
    general: { ...config.rules, ...generalSet?.rules },
    excluded: new Set(generalSet?.excludeFiles),
    ceilings: new Map(),
    exceptions: [],
    structural: [],
    failures:
      generalSets.length === 1
        ? []
        : [
            `expected one general set (the override with excludeFiles), found ${generalSets.length}`,
          ],
  };

  for (const [index, entry] of config.overrides.entries())
    classify(plan, index, entry);

  for (const [name, { files }] of plan.ceilings) {
    const general = plan.general[name];

    if (general === undefined || isOff(general))
      plan.failures.push(
        `${name}: the list has no general limit to compare with`,
      );
    checkPaths(plan, name, files, [name]);
  }

  for (const { at, files, rules } of plan.exceptions)
    checkPaths(plan, at, files, rules);

  return plan;
}

function checkCeilings(plan: Plan, run: Run, findings: readonly Finding[]) {
  for (const [name, { files, setting: listed }] of plan.ceilings) {
    const generalMax = ceilingSetting(plan.general[name], name).max;
    const above = findings.filter((finding) => finding.rule === name);

    for (const file of files)
      if (!above.some((finding) => finding.file === file))
        plan.failures.push(
          `${name}: ${file} has no place above ${generalMax}; remove it from the ${name} list in .oxlintrc.json`,
        );

    let measured = Math.max(
      generalMax,
      ...above.flatMap((finding) =>
        files.includes(finding.file) && finding.value !== undefined
          ? [finding.value]
          : [],
      ),
    );

    // The nested-calls rule reports no number: probe below the listed
    // Maximum until a place is found.
    if (
      above.length > 0 &&
      above.every((finding) => finding.value === undefined)
    )
      for (measured = listed.max; measured > generalMax; measured--) {
        const probe = lint(
          { ...run, typeAware: false },
          { [name]: ["error", { ...listed.options, max: measured - 1 }] },
          files,
        );

        if (probe.some((finding) => finding.rule === name)) break;
      }

    if (above.length > 0 && listed.max > measured)
      plan.failures.push(
        `${name}: the list maximum ${listed.max} is above the measured maximum ${measured}; set "max" to ${measured} in the ${name} list in .oxlintrc.json`,
      );
  }
}

function checkExceptions(plan: Plan, findings: readonly Finding[]) {
  for (const { at, files, rules } of plan.exceptions)
    for (const rule of rules)
      for (const file of files)
        if (
          !findings.some(
            (finding) => finding.rule === rule && finding.file === file,
          )
        )
          plan.failures.push(
            `${at}: ${file} has no ${rule} finding with the rule on; remove it from this list in .oxlintrc.json`,
          );
}

function measure(plan: Plan, config: LintConfig, scratch: string) {
  const ceilingFiles = [
    ...new Set([...plan.ceilings.values()].flatMap((list) => list.files)),
  ];

  const ceilingRun = {
    scratch,
    builtins: config.plugins,
    plugins: [],
    typeAware: false,
  };

  const ceilingFindings =
    ceilingFiles.length > 0
      ? lint(
          ceilingRun,
          Object.fromEntries(
            [...plan.ceilings.keys()].map((name) => [name, plan.general[name]]),
          ),
          ceilingFiles,
        )
      : [];

  checkCeilings(plan, ceilingRun, ceilingFindings);

  const exceptionRules = [
    ...new Set(plan.exceptions.flatMap((list) => list.rules)),
  ];

  const exceptionFiles = [
    ...new Set(plan.exceptions.flatMap((list) => list.files)),
  ];

  if (exceptionRules.length > 0 && exceptionFiles.length > 0)
    checkExceptions(
      plan,
      lint(
        {
          scratch,
          builtins: config.plugins,
          plugins: config.jsPlugins,
          typeAware: true,
        },
        Object.fromEntries(
          exceptionRules.map((name) => [name, plan.general[name]]),
        ),
        exceptionFiles,
      ),
    );
}

export function check(config = readLintConfig()) {
  const plan = planOf(config);

  if (plan.failures.length > 0)
    throw new Error(plan.failures.toSorted().join("\n"));

  const scratch = mkdtempSync(join(tmpdir(), "subspace-web-lint-lists-"));

  try {
    measure(plan, config, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  if (plan.failures.length > 0)
    throw new Error(plan.failures.toSorted().join("\n"));
}

if (import.meta.main) {
  try {
    check();
  } catch (error) {
    console.error(
      `Lint lists: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
