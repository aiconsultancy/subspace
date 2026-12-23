import { useLocation } from "@tanstack/react-router";
import { useCallback } from "react";

export function useTargetComment() {
  return useLocation({
    select: ({ hash }) =>
      /^comment-[\da-f-]{36}$/iu.test(hash)
        ? hash.slice(8).toLowerCase()
        : undefined,
  });
}

/** Focus the linked comment as soon as its asynchronously loaded row mounts. */
export function useCommentAnchor(id: string) {
  const target = useTargetComment();
  const anchored = id === target;

  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (anchored && element) {
        element.focus({ preventScroll: true });

        if ("scrollIntoView" in element)
          element.scrollIntoView({ block: "center" });
      }
    },
    [anchored],
  );

  return { id: `comment-${id}`, tabIndex: anchored ? -1 : undefined, ref };
}
