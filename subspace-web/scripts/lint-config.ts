import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The project root, whatever the working directory. */
export const projectRoot = fileURLToPath(new URL("..", import.meta.url));

/** Oxlint's JavaScript entry point; `node_modules/.bin` holds a shell shim. */
export const oxlintEntry = fileURLToPath(
  new URL("../node_modules/oxlint/bin/oxlint", import.meta.url),
);

/** Oxfmt's JavaScript entry point. */
export const oxfmtEntry = fileURLToPath(
  new URL("../node_modules/oxfmt/bin/oxfmt", import.meta.url),
);

export const spacingRule = "anti-slop/require-readable-spacing";

/** What `pnpm lint` lints; `ignorePatterns` in `.oxlintrc.json` trims it. */
export const lintRoots = ["."];

export type RuleMap = Readonly<Record<string, unknown>>;

export interface Override {
  readonly files?: readonly string[];
  readonly excludeFiles?: readonly string[];
  readonly rules?: RuleMap;
}

export interface JsPlugin {
  readonly name: string;
  readonly specifier: string;
}

export interface LintConfig {
  readonly raw: unknown;
  readonly rules: RuleMap;
  readonly plugins: readonly string[];
  readonly jsPlugins: readonly JsPlugin[];
  readonly ignorePatterns: readonly string[];
  readonly overrides: readonly Override[];
}

/** True for a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown, at: string): string[] {
  if (value === undefined) return [];

  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`${at} must be a list of strings`);

  return value.filter((item): item is string => typeof item === "string");
}

function ruleMap(value: unknown, at: string): RuleMap {
  if (value === undefined) return {};

  if (!isRecord(value)) throw new Error(`${at} must be an object`);

  return value;
}

function override(value: unknown, index: number): Override {
  const at = `overrides[${index}]`;

  if (!isRecord(value)) throw new Error(`${at} must be an object`);

  const parsed: {
    files?: string[];
    excludeFiles?: string[];
    rules?: RuleMap;
  } = {};

  if ("files" in value) parsed.files = strings(value["files"], `${at}.files`);

  if ("excludeFiles" in value)
    parsed.excludeFiles = strings(value["excludeFiles"], `${at}.excludeFiles`);

  if ("rules" in value) parsed.rules = ruleMap(value["rules"], `${at}.rules`);

  return parsed;
}

function jsPlugin(value: unknown, index: number): JsPlugin {
  if (
    !isRecord(value) ||
    typeof value["name"] !== "string" ||
    typeof value["specifier"] !== "string"
  )
    throw new Error(`jsPlugins[${index}] needs a name and a specifier`);

  return { name: value["name"], specifier: value["specifier"] };
}

/** Reads `.oxlintrc.json` and checks the parts the lint scripts use. */
export function parseLintConfig(raw: unknown): LintConfig {
  if (!isRecord(raw)) throw new Error("The configuration is not an object");

  const overrides = raw["overrides"] ?? [];
  const plugins = raw["jsPlugins"] ?? [];

  if (!Array.isArray(overrides) || !Array.isArray(plugins))
    throw new TypeError("overrides and jsPlugins must be lists");

  return {
    raw,
    rules: ruleMap(raw["rules"], "rules"),
    plugins: strings(raw["plugins"], "plugins"),
    jsPlugins: plugins.map((value: unknown, index) => jsPlugin(value, index)),
    ignorePatterns: strings(raw["ignorePatterns"], "ignorePatterns"),
    overrides: overrides.map((value: unknown, index) => override(value, index)),
  };
}

export function readLintConfig(path = `${projectRoot}.oxlintrc.json`) {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));

  return parseLintConfig(raw);
}

/**
 * The files the general set leaves out (`excludeFiles` of the override that
 * has the key). The list starts empty and may only shrink.
 */
export function generalExclusions(config: LintConfig) {
  const lists = config.overrides.flatMap(({ excludeFiles }) =>
    excludeFiles ? [excludeFiles] : [],
  );

  const [list, extra] = lists;

  if (!list || extra || new Set(list).size !== list.length)
    throw new Error(
      "Expected one general set with a unique excludeFiles list in .oxlintrc.json",
    );

  return list;
}
