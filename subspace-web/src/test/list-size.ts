import { act } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";

/** Gives everything this height, 0 for a screen that is hidden. */
export function setListHeight(height: number) {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(height);
}

/** Those who want to hear of sizes; jsdom, which lays nothing out, has none. */
const observers = new Set<SizeObserver>();

const isRow = (target: Element) => target instanceof HTMLLIElement;

/** Tells of a row right after it is drawn, and later by `tellSizes`. */
class SizeObserver {
  private readonly targets = new Set<Element>();
  private readonly report: (entries: readonly { target: Element }[]) => void;

  public constructor(report: SizeObserver["report"]) {
    this.report = report;
  }

  public observe(target: Element) {
    this.targets.add(target);
    observers.add(this);

    if (isRow(target))
      queueMicrotask(() => {
        act(() => {
          this.report([{ target }]);
        });
      });
  }

  public unobserve(target: Element) {
    this.targets.delete(target);

    if (this.targets.size === 0) observers.delete(this);
  }

  public disconnect() {
    this.targets.clear();
    observers.delete(this);
  }

  public tell(which: (target: Element) => boolean) {
    const entries = [...this.targets].flatMap((target) =>
      which(target) ? [{ target }] : [],
    );

    if (entries.length > 0) this.report(entries);
  }
}

function tellSizes(which: (target: Element) => boolean) {
  act(() => {
    for (const observer of observers) observer.tell(which);
  });
}

/** Has the browser find that rows are this high, those to come too. */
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
  tellSizes(isRow);
}

/** Has the browser find that lists are now this high, after `tellRowHeight`. */
export function tellListHeight(height: number) {
  setListHeight(height);
  tellSizes((target) => !isRow(target));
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
