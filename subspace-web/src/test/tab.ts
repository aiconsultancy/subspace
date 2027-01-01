import { act } from "@testing-library/react";
import { vi } from "vitest";

const heldFrames: FrameRequestCallback[] = [];

/**
 * Shows or hides the browser tab, until the test's mocks are restored. A
 * hidden tab draws no frames; what waits for one goes on when it is shown.
 */
export function setTab(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);

  const frames = vi.spyOn(globalThis, "requestAnimationFrame");

  if (state === "hidden")
    frames.mockImplementation((draw) => heldFrames.push(draw));
  else {
    frames.mockRestore();

    for (const draw of heldFrames.splice(0))
      globalThis.requestAnimationFrame(draw);
  }

  act(() => {
    // The query client listens on the window.
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
}
