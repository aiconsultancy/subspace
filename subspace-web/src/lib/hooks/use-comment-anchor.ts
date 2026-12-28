import { useLocation } from "@tanstack/react-router";
import { useCallback, useState } from "react";

export function useTargetComment() {
  return useLocation({
    select: ({ hash }) =>
      /^comment-[\da-f-]{36}$/iu.test(hash)
        ? hash.slice(8).toLowerCase()
        : undefined,
  });
}

/** Focuses an element, by default in the middle of the screen. */
export function focusInView(
  element: HTMLElement,
  block: ScrollLogicalPosition = "center",
) {
  element.focus({ preventScroll: true });

  if ("scrollIntoView" in element) element.scrollIntoView({ block });
}

/** An already linked target will not remount on a second click. */
export function focusComment(id: string) {
  document.querySelector<HTMLElement>(`#comment-${id}`)?.focus();
}

/** Focus the linked comment as soon as its asynchronously loaded row mounts. */
export function useCommentAnchor(id: string) {
  const target = useTargetComment();
  const anchored = id === target;

  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (anchored && element) focusInView(element);
    },
    [anchored],
  );

  return { id: `comment-${id}`, tabIndex: anchored ? -1 : undefined, ref };
}

/** Reset only the view choice on each new target, including a return to a previous link. */
export function useCommentChoice<T>(target: string | undefined) {
  const [choice, setChoice] = useState<{
    target: string | undefined;
    value: T;
  }>();

  if (choice && choice.target !== target) setChoice(undefined);

  const choose = useCallback(
    (value: T) => {
      setChoice({ target, value });
    },
    [target],
  );

  return [
    choice?.target === target ? choice?.value : undefined,
    choose,
  ] as const;
}
