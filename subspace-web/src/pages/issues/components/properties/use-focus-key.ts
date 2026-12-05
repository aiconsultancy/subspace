import { useEffect, useRef } from "react";

/** Focuses the element when it mounts and again whenever `key` changes. */
export function useFocusKey<Element extends HTMLElement>(key: number) {
  const element = useRef<Element>(null);

  useEffect(() => {
    if (key >= 0) element.current?.focus();
  }, [key]);

  return element;
}
