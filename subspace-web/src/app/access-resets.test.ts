import { describe, expect, it, vi } from "vitest";

import { createTestServices, signInAs } from "@/test/services.ts";

import { createAccessResets } from "./access-resets.ts";

describe("access resets", () => {
  it("runs every registered reset, even after one fails", () => {
    const resets = createAccessResets();

    const first = vi.fn<() => void>(() => {
      throw new Error("Broken reset.");
    });

    const second = vi.fn<() => void>();

    const error = vi.spyOn(console, "error").mockImplementation(() => {
      // Expected failure.
    });

    resets.register(first);
    const remove = resets.register(second);

    resets.run();
    remove();
    resets.run();

    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("run when access changes", async () => {
    const services = createTestServices();
    const reset = vi.fn<() => void>();

    await signInAs(services, "contributor");
    services.accessResets.register(reset);

    const stop = services.live.start();

    services.live.announceAccessChanged();
    stop();

    expect(reset).toHaveBeenCalledTimes(1);
  });
});
