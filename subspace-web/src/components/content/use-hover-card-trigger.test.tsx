import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { hoverCardStore } from "./hover-card-store.ts";
import { useHoverCardTrigger } from "./use-hover-card-trigger.ts";

import type { HoverCardStore } from "./hover-card-store.ts";

function Trigger({
  store,
  onRender,
}: {
  readonly store: HoverCardStore<"sheet">;
  readonly onRender: () => void;
}) {
  onRender();

  const { mode, anchor, triggerRef } = useHoverCardTrigger(
    store,
    "row-1",
    "card-1",
  );

  return (
    <div
      ref={triggerRef}
      data-mode={mode ?? "closed"}
      data-has-anchor={anchor === null ? "no" : "yes"}
    >
      <a href="#row-1">PLAT-1</a>
    </div>
  );
}

function parentOf(element: HTMLElement): HTMLElement {
  const parent = element.parentElement;

  if (parent === null) throw new Error("Missing trigger wrapper.");

  return parent;
}

describe("useHoverCardTrigger", () => {
  it("renders once on mount without mount-time anchor state churn and populates anchor on hover", async () => {
    const store = hoverCardStore<"sheet">({
      openDelayMs: 0,
      closeDelayMs: 0,
    });

    let renders = 0;

    render(
      <Trigger
        store={store}
        onRender={() => {
          renders += 1;
        }}
      />,
    );

    expect(renders).toBe(1);

    const wrapper = parentOf(screen.getByRole("link", { name: "PLAT-1" }));

    fireEvent.pointerEnter(wrapper, { pointerType: "mouse" });

    await waitFor(() => {
      expect(wrapper).toHaveAttribute("data-mode", "hover");
      expect(wrapper).toHaveAttribute("data-has-anchor", "yes");
    });
  });
});
