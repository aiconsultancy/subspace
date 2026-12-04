import { useBlocker } from "@tanstack/react-router";

import { unsavedMessage } from "./messages.ts";

/**
 * Asks before leaving the page (or moving to another issue) while `dirty`;
 * the browser asks on closing or reloading the tab.
 */
export function useUnsavedGuard(dirty: boolean) {
  useBlocker({
    // The browser's own confirm box, as in Subspace Desktop's web views.
    // oxlint-disable-next-line eslint/no-alert
    shouldBlockFn: () => !globalThis.confirm(unsavedMessage),
    enableBeforeUnload: dirty,
    disabled: !dirty,
  });
}
