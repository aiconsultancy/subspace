import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import type { FocusEvent } from "react";

export function evidenceNeighbours(ids: readonly string[], id: string) {
  const index = ids.indexOf(id);

  return [...ids.slice(index + 1), ...ids.slice(0, index).toReversed()];
}

/**
 * The item's own element and, when focus is in a dialog the item opened (a portal, such as its
 * screenshot viewer), that dialog too: both belong to the item.
 */
function ownedElements(item: HTMLElement, target: EventTarget) {
  if (!(target instanceof Element) || item.contains(target)) return [item];

  return [
    item,
    target.closest('[role="dialog"], [role="alertdialog"]') ?? target,
  ];
}

const within = (elements: readonly Element[], node: Node) =>
  elements.some((element) => element.contains(node));

/** Remembers which item owns focus until focus moves or the item disappears. */
export function useEvidenceItemFocus(
  ids: readonly string[],
  fallback: (neighbours: readonly string[]) => void,
) {
  const focused = useRef<{
    id: string;
    elements: readonly Element[];
    neighbours: readonly string[];
  }>(null);

  const restore = useEffectEvent(fallback);

  useEffect(() => {
    function releaseOnOutsideClick(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !within(focused.current?.elements ?? [], event.target)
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
    // React delivers focus from the item's portals here too, so its dialogs count as the item.
    handleFocus: (event: FocusEvent<HTMLElement>) => {
      focused.current = {
        id,
        elements: ownedElements(event.currentTarget, event.target),
        neighbours: evidenceNeighbours(ids, id),
      };
    },
    handleBlur: (event: FocusEvent<HTMLElement>) => {
      if (
        event.relatedTarget !== null &&
        focused.current?.id === id &&
        !within(focused.current.elements, event.relatedTarget)
      )
        focused.current = null;
    },
  });
}
