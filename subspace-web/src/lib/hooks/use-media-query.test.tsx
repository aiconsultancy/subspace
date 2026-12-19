import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useMediaQuery } from "./use-media-query.ts";

function Consumer({
  query,
  label,
}: {
  readonly query: string;
  readonly label: string;
}) {
  const matches = useMediaQuery(query);

  return <output aria-label={label}>{matches ? "yes" : "no"}</output>;
}

function createFakeMatchMedia() {
  const listeners = new Set<() => void>();
  let currentMatches = false;

  const addEventListener = vi.fn<
    (_event: string, listener: EventListenerOrEventListenerObject) => void
  >((_event, listener) => {
    if (typeof listener === "function") listeners.add(listener as () => void);
  });

  const removeEventListener = vi.fn<
    (_event: string, listener: EventListenerOrEventListenerObject) => void
  >((_event, listener) => {
    if (typeof listener === "function")
      listeners.delete(listener as () => void);
  });

  const matchMedia = vi.fn<(query: string) => MediaQueryList>(
    (query) =>
      ({
        media: query,
        get matches() {
          return currentMatches;
        },
        addEventListener,
        removeEventListener,
      }) as unknown as MediaQueryList,
  );

  return {
    matchMedia,
    addEventListener,
    removeEventListener,
    setMatches(next: boolean) {
      currentMatches = next;

      for (const listener of listeners) listener();
    },
  };
}

describe("useMediaQuery", () => {
  const original = globalThis.matchMedia;

  afterEach(() => {
    globalThis.matchMedia = original;
  });

  it("shares a single matchMedia listener across subscribers and cleans it up when all unmount", () => {
    const fake = createFakeMatchMedia();

    globalThis.matchMedia = fake.matchMedia;

    const query = "(min-width: 900px)";

    const { unmount } = render(
      <>
        <Consumer query={query} label="first" />
        <Consumer query={query} label="second" />
        <Consumer query={query} label="third" />
      </>,
    );

    expect(fake.addEventListener).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status", { name: "first" })).toHaveTextContent(
      "no",
    );

    act(() => {
      fake.setMatches(true);
    });

    expect(screen.getByRole("status", { name: "second" })).toHaveTextContent(
      "yes",
    );

    unmount();

    expect(fake.removeEventListener).toHaveBeenCalledTimes(1);
  });
});
