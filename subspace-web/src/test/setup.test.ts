import { getConfig } from "@testing-library/react";
import { describe, expect, it } from "vitest";

describe("test time limits", () => {
  it("leave a wait time to name the missing element before the test times out", ({
    task,
  }) => {
    expect(getConfig().asyncUtilTimeout).toBeLessThanOrEqual(task.timeout / 3);
  });
});
