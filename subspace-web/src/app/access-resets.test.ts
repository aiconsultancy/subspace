import { describe, expect, it, vi } from "vitest";

import { createTestServices, signInAs } from "@/test/services.ts";

import { createAccessResets } from "./access-resets.ts";

describe("access resets", () => {
  it("expires every captured scope before running reset callbacks", () => {
    const resets = createAccessResets();
    const first = resets.scope();
    const second = resets.scope();
    const during = vi.fn<() => boolean>(() => first.current);

    resets.register(during);
    expect([first.current, second.current]).toStrictEqual([true, true]);
    resets.run();

    expect(during).toHaveReturnedWith(false);
    expect(first.current).toBe(false);
    expect(second.current).toBe(false);
    expect(resets.scope().current).toBe(true);
  });

  it("keeps a scope expired after a different account signs in", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");
    const scope = services.sessionResets.scope();

    services.accessResets.run();
    expect(scope.current).toBe(true);
    await services.auth.signOut();
    await signInAs(services, "contributor");

    expect(scope.current).toBe(false);
    expect(services.sessionResets.scope().current).toBe(true);
  });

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
