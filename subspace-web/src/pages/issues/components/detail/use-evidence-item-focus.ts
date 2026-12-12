import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import type { FocusEvent } from "react";

export function evidenceNeighbours(ids: readonly string[], id: string) {
  const index = ids.indexOf(id);

  return [...ids.slice(index + 1), ...ids.slice(0, index).toReversed()];
}

/** Remembers which item owns focus until focus moves or the item disappears. */
export function useEvidenceItemFocus(
  ids: readonly string[],
  fallback: (neighbours: readonly string[]) => void,
) {
  const focused = useRef<{
    id: string;
    element: HTMLElement;
    neighbours: readonly string[];
  }>(null);

  const restore = useEffectEvent(fallback);

  useEffect(() => {
    function releaseOnOutsideClick(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !focused.current?.element.contains(event.target)
      )
        focused.current = null;
    }

    document.addEventListener("pointerdown", releaseOnOutsideClick, true);

    return () => {
      document.removeEventListener("pointerdown", releaseOnOutsideClick, true);
    };
  }, []);

  useLayoutEffect(() => {
    const item = focused.current;

    if (item === null) return;

    if (ids.includes(item.id)) {
      focused.current = {
        ...item,
        neighbours: evidenceNeighbours(ids, item.id),
      };

      return;
    }

    focused.current = null;

    if (document.activeElement === document.body) restore(item.neighbours);
  }, [ids]);

  return (id: string) => ({
    handleFocus: (event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.target))
        focused.current = {
          id,
          element: event.currentTarget,
          neighbours: evidenceNeighbours(ids, id),
        };
    },
    handleBlur: (event: FocusEvent<HTMLElement>) => {
      if (
        event.relatedTarget !== null &&
        !event.currentTarget.contains(event.relatedTarget) &&
        focused.current?.id === id
      )
        focused.current = null;
    },
  });
}
