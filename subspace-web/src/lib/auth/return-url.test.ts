import { describe, expect, it } from "vitest";

import { safeReturnUrl } from "./return-url.ts";

describe("safeReturnUrl", () => {
  it.each([
    "/issues/mine",
    "/projects?initiative=00000000-0000-4000-8000-000000000000",
    "/documents/PLAT-DOC-4#history",
  ])("keeps the app path %s", (path) => {
    expect(safeReturnUrl(path)).toBe(path);
  });

  it.each([
    undefined,
    "",
    "issues",
    "https://example.com/",
    "//example.com",
    "/\\example.com",
    "/issues\n",
    "/sign-in",
    "/sign-in?returnUrl=/",
    "/auth/callback",
    "/awaiting-access",
    "/problem",
  ])("replaces %j with the root", (value) => {
    expect(safeReturnUrl(value)).toBe("/");
  });
});
