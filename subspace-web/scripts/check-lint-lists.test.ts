import { describe, expect, it } from "vitest";

import { check, planOf } from "./check-lint-lists.ts";
import { parseLintConfig, readLintConfig } from "./lint-config.ts";

const general = {
  files: ["src/**/*.{ts,tsx}"],
  excludeFiles: [],
  rules: {
    "eslint/max-params": ["error", { max: 6 }],
    "typescript/no-explicit-any": "error",
  },
};

function failures(overrides: readonly unknown[], extra: object = {}) {
  return planOf(parseLintConfig({ overrides, ...extra })).failures;
}

describe("planOf", () => {
  it("accepts the project's own configuration", () => {
    expect(planOf(readLintConfig()).failures).toStrictEqual([]);
  });

  it("requires exactly one general set", () => {
    expect(failures([])).toStrictEqual([
      "expected one general set (the override with excludeFiles), found 0",
    ]);
  });

  it("refuses an exception list for a rule the general set does not turn on", () => {
    expect(
      failures([
        general,
        { files: ["src/main.tsx"], rules: { "eslint/no-console": "off" } },
      ]),
    ).toStrictEqual([
      "override 1 (src/main.tsx): eslint/no-console is not on in the general set, so this list turns nothing off",
    ]);
  });

  it("refuses patterns and unsorted paths in a list", () => {
    expect(
      failures([
        general,
        {
          files: ["src/router.tsx", "src/**"],
          rules: { "typescript/no-explicit-any": "off" },
        },
      ]),
    ).toStrictEqual([
      "override 1 (src/router.tsx, src/**): list files must be unique and sorted",
      "override 1 (src/router.tsx, src/**): src/** is a pattern; list literal paths",
    ]);
  });

  it("refuses an override that turns a ceiling rule off", () => {
    expect(
      failures([
        general,
        { files: ["src/main.tsx"], rules: { "eslint/max-params": "off" } },
      ]),
    ).toContain(
      "override 1 (src/main.tsx): turns the ceiling rule eslint/max-params off; list the file in the eslint/max-params list instead",
    );
  });

  it("refuses keys it does not read", () => {
    expect(() => failures([{ ...general, env: {} }], { settings: {} })).toThrow(
      'top level: key "settings" is not allowed',
    );
  });
});

describe("check", () => {
  it("fails a listed file that no longer has a finding", () => {
    const config = parseLintConfig({
      plugins: ["typescript"],
      overrides: [
        general,
        {
          files: ["src/lib/page-title.ts"],
          rules: { "typescript/no-explicit-any": "off" },
        },
      ],
    });

    expect(() => {
      check(config);
    }).toThrow(
      "src/lib/page-title.ts has no typescript/no-explicit-any finding with the rule on",
    );
  });

  it("fails a ceiling list whose file is under the general limit", () => {
    const config = parseLintConfig({
      overrides: [
        general,
        {
          files: ["src/lib/page-title.ts"],
          rules: { "eslint/max-params": ["error", { max: 9 }] },
        },
      ],
    });

    expect(() => {
      check(config);
    }).toThrow("src/lib/page-title.ts has no place above 6");
  });
});
