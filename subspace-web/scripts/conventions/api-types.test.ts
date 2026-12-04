import { describe, expect, it } from "vitest";

import { apiTypesFile, compareApiTypes, largeFileLimit } from "./api-types.ts";

describe("compareApiTypes", () => {
  it("passes identical output under the size limit", () => {
    expect(compareApiTypes("export {};\n", "export {};\n")).toStrictEqual([]);
  });

  it("reports drift from the specification", () => {
    expect(compareApiTypes("old\n", "new\n")).toStrictEqual([
      {
        file: apiTypesFile,
        message:
          "out of date with ../subspace-api/openapi.json; run pnpm api-types and commit the result",
      },
    ]);
  });

  it("reports output over the large-file limit", () => {
    const big = "x".repeat(largeFileLimit + 1);

    expect(compareApiTypes(big, big)).toHaveLength(1);
  });
});
