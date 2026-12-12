import { afterEach, describe, expect, it, vi } from "vitest";

import {
  issueLayoutKey,
  readIssueLayout,
  storeIssueLayout,
  storedIssueLayout,
} from "./issue-layout.ts";

describe("issue layout", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("reads list and board, and nothing else", () => {
    expect(readIssueLayout("list")).toBe("list");
    expect(readIssueLayout("board")).toBe("board");

    for (const value of ["Board", " board", "", "grid", 1, null, undefined, {}])
      expect(readIssueLayout(value)).toBeUndefined();
  });

  it("is list until a layout is stored, then the stored one", () => {
    expect(storedIssueLayout()).toBe("list");
    expect(storeIssueLayout("board")).toBe(true);
    expect(localStorage.getItem(issueLayoutKey)).toBe("board");
    expect(storedIssueLayout()).toBe("board");
  });

  it("is list for an unknown stored value", () => {
    localStorage.setItem(issueLayoutKey, "kanban");

    expect(storedIssueLayout()).toBe("list");
  });

  it("is list, and reports a failed save, when storage is refused", () => {
    const refused = () => {
      throw new DOMException("Refused.", "SecurityError");
    };

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refused);

    expect(storedIssueLayout()).toBe("list");
    expect(storeIssueLayout("board")).toBe(false);
  });
});
