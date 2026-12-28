import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useStrayFiles } from "./use-stray-files.ts";

function Page() {
  useStrayFiles();

  return (
    <main>
      <iframe title="Document" sandbox="" />
    </main>
  );
}

const files = { dataTransfer: { types: ["Files"] } };

/** Without drag events, jsdom would drop `relatedTarget`. It is null on leaving the window. */
function leave(element: Element, relatedTarget: Element | null) {
  fireEvent(
    element,
    new MouseEvent("dragleave", { bubbles: true, relatedTarget }),
  );
}

describe("a frame on the page", () => {
  it("lets files go past it while they are dragged over the window", () => {
    render(<Page />);

    const frame = screen.getByTitle("Document");
    const main = screen.getByRole("main");

    fireEvent.dragEnter(main, files);
    leave(main, document.body);
    expect(frame.style.pointerEvents).toBe("none");

    leave(main, null);
    expect(frame.style.pointerEvents).toBe("");
  });

  it("is back in use after the drop", () => {
    render(<Page />);

    const frame = screen.getByTitle("Document");

    fireEvent.dragOver(document.body, files);
    expect(frame.style.pointerEvents).toBe("none");
    expect(fireEvent.drop(document.body, files)).toBe(false);
    expect(frame.style.pointerEvents).toBe("");
  });

  it("is left alone by other drags", () => {
    render(<Page />);
    fireEvent.dragEnter(document.body, {
      dataTransfer: { types: ["text/plain"] },
    });
    expect(screen.getByTitle("Document").style.pointerEvents).toBe("");
  });
});
