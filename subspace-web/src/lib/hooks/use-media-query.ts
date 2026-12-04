import { useCallback, useSyncExternalStore } from "react";

/** True while the media query matches; false where `matchMedia` is missing. */
export function useMediaQuery(query: string) {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof globalThis.matchMedia !== "function")
        return () => {
          // Nothing was subscribed.
        };

      const list = globalThis.matchMedia(query);

      list.addEventListener("change", onChange);

      return () => {
        list.removeEventListener("change", onChange);
      };
    },
    [query],
  );

  const getSnapshot = useCallback(
    () =>
      typeof globalThis.matchMedia === "function" &&
      globalThis.matchMedia(query).matches,
    [query],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
