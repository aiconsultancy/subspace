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
  const history = createMemoryHistory({ initialEntries: ["/evidence"] });
  const router = createRouter({ routeTree: createRootRoute(), history });

  return {
    history,
    ...render(ui, {
      wrapper: ({ children }) => (
        <RouterContextProvider router={router}>
          {children}
        </RouterContextProvider>
      ),
    }),
  };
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
    <>
      <UrlSearchBox label="Search evidence" search={search} />
      <button
        type="button"
        onClick={() => {
          search.clear();
        }}
      >
        Clear filters
      </button>
    </>
  ) : null;
}

/**
 * Types into the field, runs `step` with the search still queued, then
 * `beforeTimer` before the debounce runs out.
 */
function withQueuedSearch(
  onSearch: (text: string) => void,
  step: (history: ReturnType<typeof createMemoryHistory>) => void,
  beforeTimer?: () => void,
) {
  const { history } = renderSearchBox(
    <SearchBox value="" onSearch={onSearch} />,
  );

  vi.useFakeTimers();

  try {
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "queued draft" },
    });
    act(() => {
      step(history);
    });
    beforeTimer?.();
    act(() => {
      vi.runAllTimers();
    });
  } finally {
    vi.useRealTimers();
  }
}

describe("URL search", () => {
  it("waits for a pause in typing before it searches", async () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { container } = renderSearchBox(
      <SearchBox value="" onSearch={onSearch} />,
    );

    const field = screen.getByRole("searchbox", { name: "Search evidence" });

    vi.useFakeTimers();

    try {
      fireEvent.change(field, { target: { value: "dep" } });
      act(() => {
        vi.advanceTimersByTime(299);
      });
      fireEvent.change(field, { target: { value: "deploy" } });
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(onSearch).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onSearch).toHaveBeenCalledExactlyOnceWith("deploy");
    } finally {
      vi.useRealTimers();
    }

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("drops the queued search when history leaves the page", () => {
    const onSearch = vi.fn<(text: string) => void>();

    withQueuedSearch(
      onSearch,
      (history) => {
        history.push("/decisions");
      },
      () => {
        expect(screen.getByRole("searchbox")).toHaveValue("");
      },
    );

    expect(onSearch).not.toHaveBeenCalled();
  });

  it("drops the queued search on Back and restores the applied value", () => {
    const onSearch = vi.fn<(text: string) => void>();

    withQueuedSearch(onSearch, (history) => {
      history.push("/evidence?q=older");
      history.back();
    });

    expect(onSearch).not.toHaveBeenCalled();
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("keeps the queued search through a change of filters on the same page", () => {
    const onSearch = vi.fn<(text: string) => void>();

    withQueuedSearch(onSearch, (history) => {
      history.replace("/evidence?state=open");
    });

    expect(onSearch).toHaveBeenCalledExactlyOnceWith("queued draft");
  });

  it("empties the field and drops the queued search when filters are cleared", async () => {
    const onSearch = vi.fn<(text: string) => void>();

    const { container } = renderSearchBox(
      <SearchBox value="applied" onSearch={onSearch} />,
    );

    const field = screen.getByRole("searchbox", { name: "Search evidence" });

    vi.useFakeTimers();

    try {
      fireEvent.change(field, { target: { value: "queued draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(field).toHaveValue("");
      act(() => {
        vi.runAllTimers();
      });
      expect(onSearch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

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
