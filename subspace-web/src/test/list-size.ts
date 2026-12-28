import { act } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";

/** Gives everything this height, 0 for a screen that is hidden. */
export function setListHeight(height: number) {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(height);
}

/** Has the browser find, once a row is drawn, that it is this high. */
export function tellRowHeight(height: number) {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    function offsetHeight(this: HTMLElement) {
      return this instanceof HTMLLIElement ? height : 0;
    },
  );
  vi.stubGlobal("ResizeObserver", SizeObserver);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

/** Who wants to hear that a list, and not a row in it, has another size. */
const listObservers = new Map<Element, SizeObserver["tell"]>();

/** Has the browser find that lists are now this high, after `tellRowHeight`. */
export function tellListHeight(height: number) {
  setListHeight(height);
  act(() => {
    for (const [target, tellOf] of listObservers) tellOf([{ target }]);
  });
}

/** Tells of each row once, right after it is drawn, and of lists by `tellListHeight`; jsdom has none. */
class SizeObserver {
  private readonly tell: (entries: readonly { target: Element }[]) => void;

  public constructor(tell: SizeObserver["tell"]) {
    this.tell = tell;
  }

  public observe(target: Element) {
    if (target instanceof HTMLLIElement)
      queueMicrotask(() => {
        act(() => {
          this.tell([{ target }]);
        });
      });
    else listObservers.set(target, this.tell);
  }

  public readonly unobserve = (target: Element) => {
    listObservers.delete(target);
  };

  public readonly disconnect = () => {
    // Each row was told of once.
  };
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

/** Tells of a scroll as a browser does: later, and only while the tab is shown. */
function tellLater(area: Element) {
  if (document.visibilityState === "visible")
    queueMicrotask(() => {
      tell(area);
    });
  else
    document.addEventListener(
      "visibilitychange",
      () => {
        tellLater(area);
      },
      { once: true },
    );
}

/** Makes the browser slow to tell of a scroll: not before the test ends. */
export function holdScrollEvents() {
  Element.prototype.scrollTo = function scrollTo(
    this: Element,
    options?: ScrollToOptions | number,
  ) {
    if (typeof options === "object") moveTo(this, options.top ?? 0);
  };
}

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
    tellLater(this);
  };
}
