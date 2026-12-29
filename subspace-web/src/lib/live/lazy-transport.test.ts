import { describe, expect, it, vi } from "vitest";
import { lazyTransport } from "./lazy-transport.ts";

describe("lazy transport", () => {
  it("skips authentication when cancelled while loading the transport", async () => {
    const controller = new AbortController();
    const token = vi.fn<() => Promise<string>>(async () => "unused");

    const opening = lazyTransport(token).open({
      projectKeys: [],
      signal: controller.signal,
      onEvent: vi.fn<() => void>(),
      onActivity: vi.fn<() => void>(),
    });

    controller.abort();
    await opening;
    expect(token).not.toHaveBeenCalled();
  });
});
