import { act, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { UrlSearchBox } from "./UrlSearchBox.tsx";

describe("URL search", () => {
  it("submits on Enter and cancels the queued search", async () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { container } = render(
      <UrlSearchBox label="Search evidence" value="" onSearch={onSearch} />,
    );

    const field = screen.getByRole("searchbox", { name: "Search evidence" });

    vi.useFakeTimers();

    try {
      fireEvent.change(field, { target: { value: " deployment " } });
      expect(onSearch).not.toHaveBeenCalled();
      fireEvent.keyDown(field, { key: "Enter" });
      expect(onSearch).toHaveBeenCalledExactlyOnceWith("deployment");
      act(() => {
        vi.runAllTimers();
      });
      expect(onSearch).toHaveBeenCalledExactlyOnceWith("deployment");
    } finally {
      vi.useRealTimers();
    }

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
