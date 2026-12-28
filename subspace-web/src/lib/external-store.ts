import { useSyncExternalStore } from "react";

/** One value outside React that components read and are told about. */
export interface ExternalStore<Value> {
  readonly get: () => Value;
  readonly set: (next: Value) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/** A store for one app-wide value, such as the open file viewer. */
export function externalStore<Value>(initial: Value): ExternalStore<Value> {
  let value = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => value,
    set: (next) => {
      value = next;

      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The store's value, re-rendering when it changes. */
export function useExternalStore<Value>(store: ExternalStore<Value>) {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
