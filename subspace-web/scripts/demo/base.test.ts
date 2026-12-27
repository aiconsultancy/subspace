import { describe, expect, it } from "vitest";

import { readDemoBase } from "./base.ts";

describe("readDemoBase", () => {
  it("is the site's root without a value", () => {
    expect(readDemoBase("")).toBe("/");
  });

  it.each(["/", "/demo/", "/subspace/demo/", "/apps/v1.2/my_demo-1/"])(
    "accepts the folder %s",
    (folder) => {
      expect(readDemoBase(folder)).toBe(folder);
    },
  );

  it.each([
    "subspace/demo/",
    "/subspace/demo",
    "//example.com/",
    "https://example.com/demo/",
    "/subspace/../demo/",
    "/subspace/demo/?a=/",
    "/sub space/",
    "./",
  ])("refuses %s", (value) => {
    expect(() => readDemoBase(value)).toThrow(
      `SUBSPACE_DEMO_BASE must be a folder that starts and ends with "/", such as /subspace/demo/; it is "${value}".`,
    );
  });
});
