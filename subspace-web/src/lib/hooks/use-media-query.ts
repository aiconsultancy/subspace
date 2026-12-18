import { useCallback, useSyncExternalStore } from "react";

interface MediaQuerySubscription {
  readonly list: MediaQueryList;
  readonly listeners: Set<() => void>;
  readonly onChange: () => void;
  matches: boolean;
}

const subscriptions = new Map<string, MediaQuerySubscription>();

function getOrCreate(query: string): MediaQuerySubscription | null {
  if (typeof globalThis.matchMedia !== "function") return null;

  const existing = subscriptions.get(query);

  if (existing !== undefined) return existing;

  const list = globalThis.matchMedia(query);
  const listeners = new Set<() => void>();

  const entry: MediaQuerySubscription = {
    list,
    listeners,
    matches: list.matches,
    onChange: () => {
      entry.matches = list.matches;

      for (const listener of listeners) listener();
    },
  };

  list.addEventListener("change", entry.onChange);
  subscriptions.set(query, entry);

  return entry;
}

/** True while the media query matches; false where `matchMedia` is missing. */
export function useMediaQuery(query: string) {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const entry = getOrCreate(query);

      if (entry === null)
        return () => {
          // Nothing was subscribed.
        };

      entry.listeners.add(onChange);

      return () => {
        entry.listeners.delete(onChange);

        if (entry.listeners.size === 0) {
          entry.list.removeEventListener("change", entry.onChange);
          subscriptions.delete(query);
        }
      };
    },
    [query],
  );

  const getSnapshot = useCallback(() => {
    const existing = subscriptions.get(query);

    if (existing !== undefined) return existing.matches;

    return (
      typeof globalThis.matchMedia === "function" &&
      globalThis.matchMedia(query).matches
    );
  }, [query]);

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
