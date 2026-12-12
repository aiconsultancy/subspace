import { afterEach, describe, expect, it, vi } from "vitest";

import {
  commentOrderKey,
  readCommentOrder,
  storeCommentOrder,
  storedCommentOrder,
} from "./comment-order.ts";

describe("comment order", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("reads newest and oldest, and nothing else", () => {
    expect(readCommentOrder("newest")).toBe("newest");
    expect(readCommentOrder("oldest")).toBe("oldest");

    for (const value of [
      "Oldest",
      " oldest",
      "",
      "asc",
      1,
      null,
      undefined,
      {},
    ])
      expect(readCommentOrder(value)).toBeUndefined();
  });

  it("is newest until an order is stored, then the stored one", () => {
    expect(storedCommentOrder()).toBe("newest");
    expect(storeCommentOrder("oldest")).toBe(true);
    expect(localStorage.getItem(commentOrderKey)).toBe("oldest");
    expect(storedCommentOrder()).toBe("oldest");
  });

  it("stores newest when chosen again", () => {
    localStorage.setItem(commentOrderKey, "oldest");

    expect(storeCommentOrder("newest")).toBe(true);
    expect(localStorage.getItem(commentOrderKey)).toBe("newest");
  });

  it("is newest for an unknown stored value", () => {
    localStorage.setItem(commentOrderKey, "chronological");

    expect(storedCommentOrder()).toBe("newest");
  });

  it("is newest, and reports a failed save, when storage is refused", () => {
    const refused = () => {
      throw new DOMException("Refused.", "SecurityError");
    };

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refused);

    expect(storedCommentOrder()).toBe("newest");
    expect(storeCommentOrder("oldest")).toBe(false);
  });
});
