import { useLayoutEffect, useRef } from "react";

/** A final page can remove its button while that button still owns focus. */
export function useContinuationFocus(
  more: boolean,
  read: () => void,
  focusContent: () => void,
) {
  const loading = useRef(false);

  useLayoutEffect(() => {
    if (more || !loading.current) return;

    loading.current = false;

    if (document.activeElement === document.body) focusContent();
  }, [more, focusContent]);

  return () => {
    loading.current = true;
    read();
  };
}
