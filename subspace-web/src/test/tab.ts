import { act } from "@testing-library/react";
import { vi } from "vitest";

/** Shows or hides the browser tab, until the test's mocks are restored. */
export function setTab(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}
