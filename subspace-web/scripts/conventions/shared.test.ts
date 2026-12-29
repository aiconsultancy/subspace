import { afterEach, describe, expect, it, vi } from "vitest";

import { projectFiles } from "./shared.ts";

describe("projectFiles", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("finds the repository by the project's folder, whatever a hook names", () => {
    vi.stubEnv("GIT_DIR", "/nonexistent.git");
    expect(projectFiles()).toContain("package.json");
  });
});
