import { afterEach, describe, expect, it, vi } from "vitest";

import { readStored, writeStored } from "./storage.ts";

describe("stored values", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads, writes and removes in either area", () => {
    expect(writeStored("local", "subspace.test", "one")).toBe(true);
    expect(writeStored("session", "subspace.test", "two")).toBe(true);
    expect(readStored("local", "subspace.test")).toBe("one");
    expect(readStored("session", "subspace.test")).toBe("two");

    writeStored("local", "subspace.test", null);

    expect(readStored("local", "subspace.test")).toBeNull();
  });

  it("finds nothing and reports failure when storage is refused", () => {
    const refused = () => {
      throw new DOMException("Refused.", "SecurityError");
    };

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refused);

    expect(readStored("local", "subspace.test")).toBeNull();
    expect(writeStored("local", "subspace.test", "one")).toBe(false);
    expect(writeStored("session", "subspace.test", null)).toBe(false);
  });
});
