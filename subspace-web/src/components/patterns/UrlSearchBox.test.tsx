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

  it("keeps typing queued when an older submission reaches the address", () => {
    vi.useFakeTimers();

    try {
      const onSearch = vi.fn<(text: string) => void>();

      const { rerender } = render(
        <UrlSearchBox label="Search evidence" value="" onSearch={onSearch} />,
      );

      const field = screen.getByRole("searchbox", { name: "Search evidence" });

      fireEvent.change(field, { target: { value: "deploy" } });
      fireEvent.keyDown(field, { key: "Enter" });
      fireEvent.change(field, { target: { value: "deployment" } });
      rerender(
        <UrlSearchBox
          label="Search evidence"
          value="deploy"
          onSearch={onSearch}
        />,
      );

      expect(field).toHaveValue("deployment");
      expect(onSearch).toHaveBeenCalledExactlyOnceWith("deploy");
      act(() => {
        vi.runAllTimers();
      });
      expect(onSearch.mock.calls).toStrictEqual([["deploy"], ["deployment"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an external change when nothing is queued", () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { rerender } = render(
      <UrlSearchBox
        label="Search evidence"
        value="deploy"
        onSearch={onSearch}
      />,
    );

    rerender(
      <UrlSearchBox label="Search evidence" value="" onSearch={onSearch} />,
    );

    expect(
      screen.getByRole("searchbox", { name: "Search evidence" }),
    ).toHaveValue("");
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("submits a cleared draft even when the address still shows the old empty value", () => {
    const onSearch = vi.fn<(text: string) => void>();

    render(
      <UrlSearchBox label="Search evidence" value="" onSearch={onSearch} />,
    );

    const field = screen.getByRole("searchbox", { name: "Search evidence" });

    fireEvent.change(field, { target: { value: "deploy" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onSearch.mock.calls).toStrictEqual([["deploy"], [""]]);
  });
});
