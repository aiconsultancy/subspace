import { useSyncExternalStore } from "react";

/** Less than any on-screen keyboard takes, and more than a browser's own bars do. */
const leastKeyboard = 150;

function subscribe(onChange: () => void) {
  const view = globalThis.visualViewport;

  view?.addEventListener("resize", onChange);
  globalThis.addEventListener("resize", onChange);
  document.addEventListener("focusin", onChange);
  document.addEventListener("focusout", onChange);

  return () => {
    view?.removeEventListener("resize", onChange);
    globalThis.removeEventListener("resize", onChange);
    document.removeEventListener("focusin", onChange);
    document.removeEventListener("focusout", onChange);
  };
}

function isOpen() {
  const view = globalThis.visualViewport;

  if (!view) return false;

  const covered =
    document.documentElement.clientHeight - view.height * view.scale;

  return (
    covered > leastKeyboard &&
    document.activeElement?.closest("main") instanceof Element
  );
}

/**
 * Whether the on-screen keyboard is open over the page, not over a dialog.
 * Browsers do not say so themselves. Phones lay the keyboard over the page:
 * what can be seen (the visual viewport) gets shorter, and the page's own
 * viewport does not. A smaller window, a turned phone or two apps sharing the
 * screen changes both.
 */
export function useKeyboardOpen() {
  return useSyncExternalStore(subscribe, isOpen, () => false);
}
