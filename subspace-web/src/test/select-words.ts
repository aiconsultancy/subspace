/** Selects text in a page, as a mouse, a finger or the keyboard does. */
import { act } from "@testing-library/react";

// Jsdom has no layout, so a range there has no boxes.
if (!("getClientRects" in Range.prototype))
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });

/** The text node of `root`, and the place in it, where `count` characters have gone by. */
function boundary(root: Element, count: number, edge: "end" | "start") {
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = count;

  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const length = node.textContent?.length ?? 0;

    if (edge === "end" ? left <= length : left < length)
      return { node, offset: left };

    left -= length;
  }

  throw new Error("The text ends before that.");
}

/** Makes a selection, and tells the page of it as a browser does. */
export function changeSelection(change: (selection: Selection) => void) {
  const selection = document.getSelection();

  if (!selection) throw new Error("The page has no selection.");

  act(() => {
    change(selection);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

/** Selects from the start of `from` to the end of `to`, which comes after it, in `root`. */
export function selectWords(root: Element, from: string, to = from) {
  const text = root.textContent;
  const first = text.indexOf(from);
  const last = text.indexOf(to, first);

  if (first === -1 || last === -1) throw new Error("The text isn’t there.");

  const start = boundary(root, first, "start");
  const end = boundary(root, last + to.length, "end");

  changeSelection((selection) => {
    selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
  });
}
