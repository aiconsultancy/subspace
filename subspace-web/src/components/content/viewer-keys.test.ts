import { describe, expect, it } from "vitest";

import { viewerKeyAction } from "./viewer-keys.ts";

function key(name: string, modifiers: Partial<KeyboardEvent> = {}) {
  return {
    key: name,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...modifiers,
  };
}

function element(html: string, selector: string) {
  const host = document.createElement("div");

  host.innerHTML = html;

  return host.querySelector(selector);
}

describe("viewerKeyAction", () => {
  it("moves with the arrows", () => {
    expect(viewerKeyAction(key("ArrowLeft"), null, false)).toBe("previous");
    expect(viewerKeyAction(key("ArrowRight"), null, false)).toBe("next");
  });

  it("leaves the arrows alone with a modifier, in a field, in a sheet or on a zoomed image", () => {
    expect(
      viewerKeyAction(key("ArrowRight", { shiftKey: true }), null, false),
    ).toBeNull();
    expect(
      viewerKeyAction(key("ArrowRight", { metaKey: true }), null, false),
    ).toBeNull();
    expect(
      viewerKeyAction(key("ArrowRight"), element("<input>", "input"), false),
    ).toBeNull();
    expect(
      viewerKeyAction(
        key("ArrowRight"),
        element("<div data-sheet-view><button>Tab</button></div>", "button"),
        false,
      ),
    ).toBeNull();
    expect(
      viewerKeyAction(
        key("ArrowRight"),
        element('<section data-zoomed tabindex="0"></section>', "section"),
        true,
      ),
    ).toBeNull();
  });

  it("leaves the arrows to a Markdown table or code block, which they scroll", () => {
    expect(
      viewerKeyAction(
        key("ArrowLeft"),
        element(
          '<table data-scrolls tabindex="0"><tr><td>A</td></tr></table>',
          "td",
        ),
        false,
      ),
    ).toBeNull();
  });

  it("zooms with + = - and 0 on images only", () => {
    expect(viewerKeyAction(key("+"), null, true)).toBe("zoom-in");
    expect(viewerKeyAction(key("="), null, true)).toBe("zoom-in");
    expect(viewerKeyAction(key("-"), null, true)).toBe("zoom-out");
    expect(viewerKeyAction(key("0"), null, true)).toBe("fit");
  });

  it("ignores the zoom keys elsewhere", () => {
    expect(viewerKeyAction(key("+"), null, false)).toBeNull();
    expect(viewerKeyAction(key("a"), null, true)).toBeNull();
  });
});
