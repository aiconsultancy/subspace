/** What Chromium, Firefox and Safari say when a page's file does not arrive. */
const messages =
  /dynamically imported module|importing a module script failed|unable to preload css/iu;

/** Whether an error is a part of the app that did not download, not a refused request. */
export function isFailedImport(error: unknown) {
  return error instanceof Error && messages.test(error.message);
}

/**
 * The router reloads for a file it cannot find, as after a new release.
 * Offline, that would swap the app for the browser's own error, so there the
 * message is not one the router knows, and its error page shows instead.
 */
export function stayWhenOffline({
  payload,
}: WindowEventMap["vite:preloadError"]) {
  if (!navigator.onLine) payload.message = `Offline: ${payload.message}`;
}
