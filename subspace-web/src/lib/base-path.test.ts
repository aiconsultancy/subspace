import { describe, expect, it } from "vitest";

import { appPath, publicPath } from "./base-path.ts";

const folder = "/subspace/demo/";

describe("publicPath", () => {
  it("puts a path of the app in the app's folder", () => {
    expect(publicPath("/issues/PLAT-1", folder)).toBe(
      "/subspace/demo/issues/PLAT-1",
    );
    expect(publicPath("/issues/PLAT-1", "/")).toBe("/issues/PLAT-1");
  });
});

describe("appPath", () => {
  it.each([
    ["/subspace/demo/issues/PLAT-1", "/issues/PLAT-1"],
    ["/subspace/demo/", "/"],
    ["/subspace/demo", "/"],
    ["/subspace/demonstration", "/subspace/demonstration"],
  ])("reads %s as %s", (address, path) => {
    expect(appPath(address, folder)).toBe(path);
  });

  it("leaves an address alone when the app is at the root", () => {
    expect(appPath("/issues/PLAT-1", "/")).toBe("/issues/PLAT-1");
    expect(appPath("/", "/")).toBe("/");
  });
});
