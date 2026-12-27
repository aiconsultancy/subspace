import { act } from "@testing-library/react";
import { vi } from "vitest";

/** Gives everything this height, 0 for a screen that is hidden. */
export function setListHeight(height: number) {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(height);
}

/** How far down a scroll area can be scrolled. */
export const listEnd = ({ scrollHeight, clientHeight }: Element) =>
  scrollHeight - clientHeight;

const moveTo = (area: Element, top: number) => {
  area.scrollTop = Math.min(Math.max(0, top), listEnd(area));
};

const tell = (area: Element) => {
  act(() => {
    area.dispatchEvent(new Event("scroll"));
  });
};

/** Scrolls as the reader does. */
export function scrollList(area: Element, top: number) {
  moveTo(area, top);
  tell(area);
}

/**
 * Lets a list scroll in jsdom, which lays nothing out: it is 600 px high,
 * and what it holds as high as the style of its `ol` says.
 */
export function sizeLists() {
  setListHeight(600);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
    function scrollHeight(this: Element) {
      const height = this.querySelector("ol")?.style.height ?? "";

      return Math.max(this.clientHeight, Number(height.replace("px", "")));
    },
  );
  // Jsdom has none.
  Element.prototype.scrollTo = function scrollTo(
    this: Element,
    options?: ScrollToOptions | number,
  ) {
    if (typeof options !== "object") return;

    moveTo(this, options.top ?? 0);
    // A browser tells of it later too.
    queueMicrotask(() => {
      tell(this);
    });
  };
}
