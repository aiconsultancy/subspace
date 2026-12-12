import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { UrlSearchBox } from "./UrlSearchBox.tsx";
import { useUrlSearchDraft } from "./use-search-draft.ts";

import type { ReactElement } from "react";

function renderSearchBox(ui: ReactElement) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory(),
  });

  return render(ui, {
    wrapper: ({ children }) => (
      <RouterContextProvider router={router}>{children}</RouterContextProvider>
    ),
  });
}

function SearchBox({
  value,
  onSearch,
  visible = true,
}: {
  readonly value: string;
  readonly onSearch: (text: string) => void;
  readonly visible?: boolean;
}) {
  const search = useUrlSearchDraft(value, onSearch);

  return visible ? (
    <UrlSearchBox label="Search evidence" search={search} />
  ) : null;
}

describe("URL search", () => {
  it("submits on Enter and cancels the queued search", async () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { container } = renderSearchBox(
      <SearchBox value="" onSearch={onSearch} />,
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

      const { rerender } = renderSearchBox(
        <SearchBox value="" onSearch={onSearch} />,
      );

      const field = screen.getByRole("searchbox", { name: "Search evidence" });

      fireEvent.change(field, { target: { value: "deploy" } });
      fireEvent.keyDown(field, { key: "Enter" });
      fireEvent.change(field, { target: { value: "deployment" } });
      rerender(<SearchBox value="deploy" onSearch={onSearch} />);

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

  it("discards the queued search when the field unmounts and the controller stays", () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { rerender } = renderSearchBox(
      <SearchBox value="applied" onSearch={onSearch} />,
    );

    vi.useFakeTimers();

    try {
      fireEvent.change(screen.getByRole("searchbox"), {
        target: { value: "queued draft" },
      });
      rerender(
        <SearchBox value="applied" onSearch={onSearch} visible={false} />,
      );
      expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();

      act(() => {
        vi.runAllTimers();
      });
      expect(onSearch).not.toHaveBeenCalled();

      rerender(<SearchBox value="applied" onSearch={onSearch} />);
      expect(screen.getByRole("searchbox")).toHaveValue("applied");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an external change when nothing is queued", () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { rerender } = renderSearchBox(
      <SearchBox value="deploy" onSearch={onSearch} />,
    );

    rerender(<SearchBox value="" onSearch={onSearch} />);

    expect(
      screen.getByRole("searchbox", { name: "Search evidence" }),
    ).toHaveValue("");
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("submits a cleared draft even when the address still shows the old empty value", () => {
    const onSearch = vi.fn<(text: string) => void>();

    renderSearchBox(<SearchBox value="" onSearch={onSearch} />);

    const field = screen.getByRole("searchbox", { name: "Search evidence" });

    fireEvent.change(field, { target: { value: "deploy" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onSearch.mock.calls).toStrictEqual([["deploy"], [""]]);
  });
});
